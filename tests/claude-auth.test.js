'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  resolveClaudeEnv,
  readClaudeCredentials,
  hasClaudeCliAuth,
  backupClaudeCredentials,
  restoreClaudeCredentials,
  claudeAuthStatus,
  parseOAuthUsagePayload,
  fetchClaudeOAuthUsage,
  anthropicModelId,
  askAnthropicApi,
  isClaudeAuthError,
} = require('../src/main/claude-auth');

test('resolveClaudeEnv decrypts setup-token and Anthropic key into CLI env', () => {
  const cfg = {
    apiKeys: {
      claudeOauth: 'enc:oat-123',
      anthropic: 'enc:api-456',
    },
  };
  const openKey = (v) => v.replace(/^enc:/, '');
  const resolved = resolveClaudeEnv(cfg, { baseEnv: { PATH: 'x' }, openKey });
  assert.equal(resolved.mode, 'setup-token');
  assert.equal(resolved.oauthToken, 'oat-123');
  assert.equal(resolved.apiKey, 'api-456');
  assert.equal(resolved.env.CLAUDE_CODE_OAUTH_TOKEN, 'oat-123');
  assert.equal(resolved.env.ANTHROPIC_API_KEY, 'api-456');
});

test('readClaudeCredentials and backupClaudeCredentials handle wiped vs healthy OAuth files', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capri-ca-'));
  try {
    const credPath = path.join(dir, '.credentials.json');
    const userDataDir = path.join(dir, 'userData');
    fs.writeFileSync(credPath, JSON.stringify({
      claudeAiOauth: { accessToken: '', refreshToken: '', expiresAt: 0, subscriptionType: 'pro' },
    }));
    const empty = readClaudeCredentials(credPath);
    assert.equal(empty.hasAccess, false);
    assert.equal(empty.isExpired, true);
    assert.equal(hasClaudeCliAuth({ env: {}, credentialsPath: credPath }), false);
    assert.equal(backupClaudeCredentials({ userDataDir, sealKey: (s) => `sealed:${s}`, credentialsPath: credPath }), false);

    // With setup-token in env, CLI auth is ready even when .credentials.json is wiped
    assert.equal(hasClaudeCliAuth({ env: { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-test' }, credentialsPath: credPath }), true);

    // Healthy credentials get backed up
    fs.writeFileSync(credPath, JSON.stringify({
      claudeAiOauth: {
        accessToken: 'tok-live',
        refreshToken: 'ref-live',
        expiresAt: Date.now() + 3600_000,
        subscriptionType: 'pro',
      },
    }));
    const healthy = readClaudeCredentials(credPath);
    assert.equal(healthy.hasAccess, true);
    assert.equal(healthy.isExpired, false);
    assert.equal(hasClaudeCliAuth({ env: {}, credentialsPath: credPath }), true);
    assert.equal(backupClaudeCredentials({ userDataDir, sealKey: (s) => `sealed:${s}`, credentialsPath: credPath }), true);

    // Wiped or missing .credentials.json gets restored from encrypted backup
    fs.rmSync(credPath, { force: true });
    assert.equal(readClaudeCredentials(credPath).exists, false);
    assert.equal(restoreClaudeCredentials({ userDataDir, openKey: (s) => s.replace(/^sealed:/, ''), credentialsPath: credPath }), true);
    assert.equal(readClaudeCredentials(credPath).accessToken, 'tok-live');

    const status = claudeAuthStatus({ capriBrowserProfile: 'C:\\camoufox\\MAIN' }, {
      userDataDir,
      credentialsPath: credPath,
      baseEnv: {},
      exe: 'claude.exe',
    });
    assert.equal(status.primaryMode, 'oauth');
    assert.equal(status.hasBackup, true);
    assert.deepEqual(status.activeModes, ['oauth', 'web', 'antigravity']);
    assert.equal(JSON.stringify(status).includes('tok-live'), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('fetchClaudeOAuthUsage parses 5h and 7d utilization payloads without spawning CLI', async () => {
  const now = Date.UTC(2026, 10, 29, 12, 0, 0);
  const windows = await fetchClaudeOAuthUsage('sk-ant-oat01-demo', {
    now,
    fetchImpl: async (url, init) => {
      assert.match(url, /\/api\/oauth\/usage$/);
      assert.equal(init.headers.authorization, 'Bearer sk-ant-oat01-demo');
      return {
        ok: true,
        json: async () => ({
          five_hour: { utilization: 32, resets_at: '2026-11-29T17:00:00.000Z' },
          seven_day: { utilization: 65, resets_at: '2026-12-04T00:00:00.000Z' },
        }),
      };
    },
  });
  assert.deepEqual(windows, [
    { minutes: 300, remaining: 68, resetsAt: Date.parse('2026-11-29T17:00:00.000Z'), checkedAt: now },
    { minutes: 10080, remaining: 35, resetsAt: Date.parse('2026-12-04T00:00:00.000Z'), checkedAt: now },
  ]);

  const frac = parseOAuthUsagePayload({ five_hour: { utilization: 0.25 } }, now);
  assert.equal(frac[0].remaining, 75);
});

test('askAnthropicApi streams text and usage from Anthropic Messages SSE', async () => {
  const chunks = [
    'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":12,"cache_read_input_tokens":8}}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Привет, "}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"мир!"}}\n\n',
    'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":5}}\n\n',
  ];
  let streamed = '';
  let usageSeen = null;
  let sentBody = null;
  const answer = await askAnthropicApi('sk-ant-api03-test', [
    { role: 'system', content: 'Be brief' },
    { role: 'user', content: 'Hi' },
  ], (d) => { streamed += d; }, null, {
    model: 'opus',
    onUsage: (u) => { usageSeen = u; },
    fetchImpl: async (_url, init) => {
      sentBody = JSON.parse(init.body);
      return {
        ok: true,
        body: (async function* () {
          for (const c of chunks) yield Buffer.from(c, 'utf8');
        }()),
      };
    },
  });
  assert.equal(sentBody.model, anthropicModelId('opus'));
  assert.equal(sentBody.system, 'Be brief');
  assert.equal(answer, 'Привет, мир!');
  assert.equal(streamed, 'Привет, мир!');
  assert.deepEqual(usageSeen, { promptTokens: 20, evalTokens: 5, maxTokens: 200000 });
});

test('isClaudeAuthError detects OAuth and API key auth failures only', () => {
  assert.equal(isClaudeAuthError('Failed to authenticate. OAuth session expired.'), true);
  assert.equal(isClaudeAuthError(new Error('Please run /login')), true);
  assert.equal(isClaudeAuthError('rate limit reached'), false);
});
