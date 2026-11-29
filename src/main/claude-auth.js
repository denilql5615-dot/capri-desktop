'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const OAUTH_USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
const ANTHROPIC_MESSAGES_URL = 'https://api.anthropic.com/v1/messages';

const CLAUDE_AUTH_ERROR_RE = /failed to authenticate|oauth session expired|not logged in|please run \/login|claude auth login|authentication_error|invalid_api_key|invalid bearer token|oauth token.*expired|unauthorized/i;

function isClaudeAuthError(errOrText) {
  const msg = typeof errOrText === 'string' ? errOrText : String(errOrText?.message || errOrText || '');
  return CLAUDE_AUTH_ERROR_RE.test(msg);
}

function defaultCredentialsPath(env = process.env) {
  const configDir = env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  return path.join(configDir, '.credentials.json');
}

function readClaudeCredentials(credPath = defaultCredentialsPath()) {
  try {
    if (!credPath || !fs.existsSync(credPath)) {
      return { exists: false, accessToken: '', refreshToken: '', expiresAt: 0, hasAccess: false, hasRefresh: false, isExpired: true, subscriptionType: '', rateLimitTier: '' };
    }
    const raw = JSON.parse(fs.readFileSync(credPath, 'utf8'));
    const oauth = raw?.claudeAiOauth || {};
    const accessToken = typeof oauth.accessToken === 'string' ? oauth.accessToken.trim() : '';
    const refreshToken = typeof oauth.refreshToken === 'string' ? oauth.refreshToken.trim() : '';
    const expiresAt = Number(oauth.expiresAt) || 0;
    const now = Date.now();
    return {
      exists: true,
      accessToken,
      refreshToken,
      expiresAt,
      hasAccess: Boolean(accessToken),
      hasRefresh: Boolean(refreshToken),
      isExpired: !accessToken || (expiresAt > 0 && expiresAt <= now),
      subscriptionType: String(oauth.subscriptionType || ''),
      rateLimitTier: String(oauth.rateLimitTier || ''),
    };
  } catch {
    return { exists: false, accessToken: '', refreshToken: '', expiresAt: 0, hasAccess: false, hasRefresh: false, isExpired: true, subscriptionType: '', rateLimitTier: '' };
  }
}

function openConfigKey(cfg, name, openKey) {
  const raw = cfg?.apiKeys?.[name];
  if (!raw || typeof raw !== 'string') return '';
  if (typeof openKey === 'function') return String(openKey(raw) || '').trim();
  return raw.startsWith('enc:') ? '' : raw.trim();
}

function resolveClaudeEnv(cfg = {}, { baseEnv = process.env, openKey = null } = {}) {
  const oauthToken = openConfigKey(cfg, 'claudeOauth', openKey) || String(baseEnv.CLAUDE_CODE_OAUTH_TOKEN || '').trim();
  const apiKey = openConfigKey(cfg, 'anthropic', openKey) || String(baseEnv.ANTHROPIC_API_KEY || '').trim();
  const env = { ...baseEnv };
  if (oauthToken) env.CLAUDE_CODE_OAUTH_TOKEN = oauthToken;
  if (apiKey) env.ANTHROPIC_API_KEY = apiKey;
  const mode = oauthToken ? 'setup-token' : apiKey ? 'api-key' : 'oauth';
  return { env, mode, oauthToken, apiKey };
}

function hasClaudeCliAuth({ env = process.env, cfg = null, openKey = null, credentialsPath = defaultCredentialsPath(env) } = {}) {
  const resolved = cfg ? resolveClaudeEnv(cfg, { baseEnv: env, openKey }) : {
    oauthToken: String(env.CLAUDE_CODE_OAUTH_TOKEN || '').trim(),
    apiKey: String(env.ANTHROPIC_API_KEY || '').trim(),
  };
  if (resolved.oauthToken || resolved.apiKey) return true;
  const creds = readClaudeCredentials(credentialsPath);
  return Boolean((creds.hasAccess && !creds.isExpired) || (creds.hasAccess && creds.hasRefresh));
}

function backupClaudeCredentials({ userDataDir, sealKey, credentialsPath = defaultCredentialsPath() } = {}) {
  if (!userDataDir || typeof sealKey !== 'function') return false;
  try {
    const creds = readClaudeCredentials(credentialsPath);
    if (!creds.hasAccess || !creds.hasRefresh || creds.isExpired) return false;
    const raw = fs.readFileSync(credentialsPath, 'utf8');
    const sealed = sealKey(raw);
    if (!sealed) return false;
    fs.mkdirSync(userDataDir, { recursive: true });
    fs.writeFileSync(path.join(userDataDir, 'claude-credentials.backup.enc'), sealed, 'utf8');
    return true;
  } catch {
    return false;
  }
}

function hasBackupCredentials(userDataDir) {
  if (!userDataDir) return false;
  try {
    return fs.existsSync(path.join(userDataDir, 'claude-credentials.backup.enc'));
  } catch {
    return false;
  }
}

function restoreClaudeCredentials({ userDataDir, openKey, credentialsPath = defaultCredentialsPath() } = {}) {
  if (!userDataDir || typeof openKey !== 'function') return false;
  try {
    const cur = readClaudeCredentials(credentialsPath);
    if (cur.hasAccess && (!cur.isExpired || cur.hasRefresh)) return false;
    const backupFile = path.join(userDataDir, 'claude-credentials.backup.enc');
    if (!fs.existsSync(backupFile)) return false;
    const raw = openKey(fs.readFileSync(backupFile, 'utf8'));
    if (!raw || typeof raw !== 'string') return false;
    const parsed = JSON.parse(raw);
    const oauth = parsed?.claudeAiOauth;
    if (!oauth?.accessToken && !oauth?.refreshToken) return false;
    fs.mkdirSync(path.dirname(credentialsPath), { recursive: true });
    fs.writeFileSync(credentialsPath, raw, 'utf8');
    return true;
  } catch {
    return false;
  }
}

function claudeAuthStatus(cfg = {}, { userDataDir = '', openKey = null, credentialsPath = defaultCredentialsPath(), baseEnv = process.env, exe = null } = {}) {
  const resolved = resolveClaudeEnv(cfg, { baseEnv, openKey });
  const creds = readClaudeCredentials(credentialsPath);
  const oauthLoggedIn = Boolean(creds.hasAccess && (!creds.isExpired || creds.hasRefresh));
  const hasWebProfile = Boolean(cfg?.capriBrowserProfile);
  const activeModes = [];
  if (resolved.oauthToken) activeModes.push('setup-token');
  if (resolved.apiKey) activeModes.push('api-key');
  if (oauthLoggedIn) activeModes.push('oauth');
  if (hasWebProfile) activeModes.push('web');
  activeModes.push('antigravity');
  return {
    activeModes,
    primaryMode: resolved.oauthToken ? 'setup-token' : resolved.apiKey ? 'api-key' : oauthLoggedIn ? 'oauth' : hasWebProfile ? 'web' : 'antigravity',
    hasSetupToken: Boolean(resolved.oauthToken),
    hasApiKey: Boolean(resolved.apiKey),
    hasCliExe: Boolean(exe),
    hasWebProfile,
    hasBackup: hasBackupCredentials(userDataDir),
    oauth: {
      loggedIn: oauthLoggedIn,
      expiresAt: creds.expiresAt || null,
      expired: creds.isExpired,
      subscriptionType: creds.subscriptionType || null,
      rateLimitTier: creds.rateLimitTier || null,
    },
  };
}

function parseOAuthUsagePayload(data, now = Date.now()) {
  if (!data || typeof data !== 'object') return [];
  const entries = [
    [data.five_hour, 300],
    [data.seven_day, 10080],
  ];
  const windows = [];
  for (const [entry, minutes] of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const rawUtil = Number(entry.utilization);
    if (!Number.isFinite(rawUtil)) continue;
    // Anthropic OAuth usage API returns 0..100 (or occasionally 0..1 fraction if < 1 and non-integer)
    const pctUsed = rawUtil <= 1 && rawUtil > 0 && String(entry.utilization).includes('.') && rawUtil < 1 ? rawUtil * 100 : rawUtil;
    const clampedUsed = Math.max(0, Math.min(100, pctUsed));
    const parsedReset = entry.resets_at ? Date.parse(entry.resets_at) : NaN;
    windows.push({
      minutes,
      remaining: Math.round((100 - clampedUsed) * 10) / 10,
      resetsAt: Number.isFinite(parsedReset) ? parsedReset : null,
      checkedAt: now,
    });
  }
  return windows;
}

async function fetchClaudeOAuthUsage(token, { fetchImpl = fetch, timeoutMs = 6000, now = Date.now() } = {}) {
  const clean = String(token || '').trim();
  if (!clean) return [];
  try {
    const res = await fetchImpl(OAUTH_USAGE_URL, {
      method: 'GET',
      headers: {
        authorization: `Bearer ${clean}`,
        'anthropic-beta': 'oauth-2025-04-20',
        'user-agent': 'claude-code/2.1.0',
        accept: 'application/json',
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return [];
    const data = await res.json();
    return parseOAuthUsagePayload(data, now);
  } catch {
    return [];
  }
}

function anthropicModelId(model = '') {
  const clean = String(model || '').trim().toLowerCase();
  if (!clean || clean === 'sonnet') return 'claude-sonnet-4-6';
  if (clean === 'opus') return 'claude-opus-4-6';
  if (clean === 'haiku') return 'claude-haiku-4-5-20251001';
  if (clean.startsWith('claude-')) return String(model).trim();
  return 'claude-sonnet-4-6';
}

async function askAnthropicApi(apiKey, messages, onDelta = () => {}, signal = null, { model = 'sonnet', maxTokens = 4096, onUsage = null, fetchImpl = fetch } = {}) {
  const key = String(apiKey || '').trim();
  if (!key) throw new Error('ANTHROPIC_API_KEY не задан');
  const systemParts = [];
  const apiMessages = [];
  for (const m of Array.isArray(messages) ? messages : []) {
    const content = typeof m?.content === 'string' ? m.content.trim() : '';
    if (!content) continue;
    if (m.role === 'system') {
      systemParts.push(content);
    } else {
      const role = m.role === 'assistant' ? 'assistant' : 'user';
      if (apiMessages.length && apiMessages[apiMessages.length - 1].role === role) {
        apiMessages[apiMessages.length - 1].content += `\n\n${content}`;
      } else {
        apiMessages.push({ role, content });
      }
    }
  }
  if (!apiMessages.length) throw new Error('Пустой запрос');
  if (apiMessages[0].role !== 'user') apiMessages.unshift({ role: 'user', content: 'Продолжай.' });

  const body = {
    model: anthropicModelId(model),
    max_tokens: maxTokens,
    stream: true,
    messages: apiMessages,
    ...(systemParts.length ? { system: systemParts.join('\n\n') } : {}),
  };

  const res = await fetchImpl(ANTHROPIC_MESSAGES_URL, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': key,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify(body),
    ...(signal ? { signal } : {}),
  });

  if (!res.ok) {
    const raw = await res.text().catch(() => '');
    let msg = raw.slice(0, 240) || `Anthropic API answered ${res.status}`;
    try {
      const parsed = JSON.parse(raw);
      if (parsed?.error?.message) msg = parsed.error.message;
    } catch {}
    const err = new Error(msg);
    err.status = res.status;
    throw err;
  }

  const decoder = new TextDecoder();
  let buffer = '';
  let full = '';
  let promptTokens = 0;
  let evalTokens = 0;

  for await (const chunk of res.body) {
    if (signal?.aborted) throw new Error('stopped');
    buffer += decoder.decode(chunk, { stream: true });
    let nl;
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;
      let evt;
      try { evt = JSON.parse(payload); } catch { continue; }
      if (evt.type === 'error') {
        throw new Error(evt.error?.message || 'Anthropic API error');
      }
      if (evt.type === 'message_start' && evt.message?.usage) {
        promptTokens = (Number(evt.message.usage.input_tokens) || 0)
          + (Number(evt.message.usage.cache_creation_input_tokens) || 0)
          + (Number(evt.message.usage.cache_read_input_tokens) || 0);
      } else if (evt.type === 'content_block_delta' && evt.delta?.type === 'text_delta' && evt.delta.text) {
        full += evt.delta.text;
        onDelta(evt.delta.text);
      } else if (evt.type === 'message_delta' && evt.usage) {
        evalTokens = Number(evt.usage.output_tokens) || evalTokens;
      }
    }
  }

  if (onUsage && (promptTokens > 0 || evalTokens > 0)) {
    try { onUsage({ promptTokens, evalTokens, maxTokens: 200000 }); } catch {}
  }
  return full.trim();
}

function launchClaudeTerminalAuth(exe, mode = 'setup-token') {
  if (process.platform !== 'win32' || !exe) return { ok: false, error: 'Claude CLI не найден' };
  const sub = mode === 'login' ? 'auth login' : 'setup-token';
  const command = `""${exe}" ${sub}"`;
  spawn('cmd.exe', ['/d', '/c', 'start', '"Claude Auth"', 'cmd.exe', '/k', command], {
    detached: true, stdio: 'ignore', windowsVerbatimArguments: true,
  }).on('error', () => {}).unref();
  return { ok: true, mode };
}

module.exports = {
  OAUTH_USAGE_URL,
  ANTHROPIC_MESSAGES_URL,
  isClaudeAuthError,
  defaultCredentialsPath,
  readClaudeCredentials,
  resolveClaudeEnv,
  hasClaudeCliAuth,
  backupClaudeCredentials,
  restoreClaudeCredentials,
  hasBackupCredentials,
  claudeAuthStatus,
  parseOAuthUsagePayload,
  fetchClaudeOAuthUsage,
  anthropicModelId,
  askAnthropicApi,
  launchClaudeTerminalAuth,
};
