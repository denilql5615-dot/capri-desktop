'use strict';

// Read-only indexer and exporter for local developer cloud histories anchored to genesis-src:
//   - Antigravity (~/.gemini/antigravity/brain/<id>/.system_generated/logs/transcript.jsonl)
//   - Claude Code (~/.claude/projects/D--Capri-genesis-src*/*.jsonl)
//   - Codex CLI (~/.codex/{sessions,archived_sessions}/**/*.jsonl where cwd matches genesis-src)
// Never sends data anywhere; exposes summary + per-session message loading + Markdown/JSON export.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DEFAULT_PROJECT_RE = /(?:^|[\\/\s"'`:.,])genesis-src(?:$|[\\/\s"'`:.,])/i;
const GENESIS_CWD_RE = /(?:^|[\\/])genesis-src(?:$|[\\/])/i;
const CODEX_BOILERPLATE_RE = /^\s*<(?:environment_context|permissions instructions|collaboration_mode|skills_instructions|turn_aborted)\b[\s\S]*?<\/(?:environment_context|permissions instructions|collaboration_mode|skills_instructions|turn_aborted)>\s*/gi;
const AGY_REQUEST_RE = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i;
const AGY_META_STRIP_RE = /<(?:ADDITIONAL_METADATA|CONTEXT_SUMMARY|CRITICAL_[^>\s]*)>[\s\S]*?<\/(?:ADDITIONAL_METADATA|CONTEXT_SUMMARY|CRITICAL_[^>\s]*)>/gi;

const PROVIDER_TITLES = {
  local: 'Локальные',
  gemini: 'Antigravity',
  'gemini-web': 'Web Gemini',
  claude: 'Claude',
  codex: 'Codex',
  gemma: 'Gemma',
  faun: 'RP',
};

function parseTimestamp(value, fallbackMs = 0) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
  if (typeof value === 'string' && value.trim()) {
    const ms = Date.parse(value.trim());
    if (Number.isFinite(ms) && ms > 0) return ms;
  }
  return fallbackMs;
}

function cleanTitle(raw, fallback = 'Без названия') {
  const oneLine = String(raw || '')
    .replace(/<[^>]{1,60}>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!oneLine) return fallback;
  return oneLine.length > 76 ? `${oneLine.slice(0, 75).trimEnd()}…` : oneLine;
}

function extractTextBlocks(content) {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  return content
    .filter((part) => ['text', 'input_text', 'output_text'].includes(part?.type) && typeof part.text === 'string')
    .map((part) => part.text)
    .join('\n')
    .trim();
}

function cleanCodexUserText(text) {
  let s = String(text || '').trim();
  s = s.replace(CODEX_BOILERPLATE_RE, '').trim();
  if (/^#\s*AGENTS\.md instructions\b/i.test(s)) {
    const idx = s.indexOf('</INSTRUCTIONS>');
    if (idx >= 0) s = s.slice(idx + '</INSTRUCTIONS>'.length).trim();
  }
  if (/^#\s*Context from my IDE setup:/i.test(s)) {
    const reqIdx = s.search(/^#{1,3}\s*My request for Codex:\s*$/im);
    if (reqIdx >= 0) s = s.slice(reqIdx).replace(/^#{1,3}\s*My request for Codex:\s*/im, '').trim();
  }
  const psMatch = s.match(/^[A-Z]:\\[^\n]*\bpowershell\b[^\n]*\n+([\s\S]+)$/i);
  if (psMatch && psMatch[1].trim()) s = psMatch[1].trim();
  return s.trim();
}

function normalizeExternalModel(agent, rawModel) {
  const m = String(rawModel || '').trim().toLowerCase();
  if (agent === 'claude') {
    if (m.includes('opus')) return 'opus';
    if (m.includes('haiku')) return 'haiku';
    if (m.includes('sonnet')) return 'sonnet';
    return '';
  }
  if (agent === 'codex') {
    if (m.includes('astra')) return 'gpt-6.2-astra';
    if (m.includes('terra')) return 'gpt-6.1-terra';
    return 'gpt-6.2-sol';
  }
  if (agent === 'gemini') {
    if (/^(?:gemini-4-(?:carbon|neon|argon|hydrogen)-(?:low|medium|high|xhigh)|gemini-3\.8-flash-high|claude-(?:opus|sonnet)-5-5-(?:medium|high))$/.test(m)) {
      return m;
    }
    if (m.includes('carbon')) return 'gemini-4-carbon-medium';
    if (m.includes('argon')) return 'gemini-4-argon-high';
    if (m.includes('neon')) return 'gemini-4-neon-high';
    if (m.includes('flash')) return 'gemini-3.8-flash-high';
    if (m.includes('opus')) return 'claude-opus-5-5-medium';
    if (m.includes('sonnet')) return 'claude-sonnet-5-5-medium';
    return 'gemini-4-hydrogen-high';
  }
  if (agent === 'gemini-web') {
    return m.includes('hydrogen') ? 'gemini-web-hydrogen' : 'gemini-web-neon';
  }
  return '';
}

function cleanClaudeUserText(text) {
  const s = String(text || '').trim();
  if (!s) return '';
  if (/^<(?:local-command-caveat|local-command-stdout|command-name|command-message)\b/i.test(s)) {
    const cmd = s.match(/<command-name>([^<]+)<\/command-name>/i)?.[1]?.trim();
    const args = s.match(/<command-args>([^<]+)<\/command-args>/i)?.[1]?.trim();
    if (cmd) return [cmd, args].filter(Boolean).join(' ');
    return '';
  }
  return s;
}

function cleanAgyUserText(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  const m = s.match(AGY_REQUEST_RE);
  if (m && m[1].trim()) return m[1].trim();
  return s.replace(AGY_META_STRIP_RE, '').trim();
}

function safeJsonParse(line) {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

function safeReadText(filePath) {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return '';
  }
}

function parseClaudeJsonl(raw, { fallbackAt = 0, fileId = '' } = {}) {
  const lines = String(raw || '').split(/\r?\n/);
  let cwd = '';
  let sessionId = fileId;
  let model = '';
  let started = 0;
  let updated = 0;
  const messages = [];

  for (const line of lines) {
    if (!line.trim()) continue;
    const row = safeJsonParse(line);
    if (!row || typeof row !== 'object') continue;
    if (!cwd && typeof row.cwd === 'string' && row.cwd.trim()) cwd = row.cwd.trim();
    if (!sessionId && typeof row.sessionId === 'string' && row.sessionId.trim()) sessionId = row.sessionId.trim();
    const at = parseTimestamp(row.timestamp, 0);
    if (at) {
      if (!started || at < started) started = at;
      if (at > updated) updated = at;
    }
    if (row.isMeta || row.isSidechain) continue;
    if (row.type !== 'user' && row.type !== 'assistant') continue;
    const msg = row.message ?? row;
    if (!['user', 'assistant'].includes(msg?.role)) continue;
    if (row.type === 'assistant' && typeof msg.model === 'string' && msg.model.trim() && msg.model !== '<synthetic>') {
      model = msg.model.trim();
    }
    let text = extractTextBlocks(msg.content ?? msg.text);
    if (msg.role === 'user') text = cleanClaudeUserText(text);
    if (!text) continue;
    const prev = messages.at(-1);
    if (prev && prev.role === msg.role && msg.role === 'assistant') {
      prev.content = `${prev.content}\n\n${text}`.trim();
      if (model) prev.model = model;
      if (at) prev.at = at;
    } else {
      messages.push({
        role: msg.role,
        content: text,
        ...(msg.role === 'assistant' && { provider: 'claude', ...(model && { model }) }),
        ...(at && { at }),
      });
    }
  }

  return {
    sessionId,
    cwd,
    model: model || 'claude',
    started: started || fallbackAt,
    updated: updated || fallbackAt,
    messages,
  };
}

function parseCodexJsonl(raw, { fallbackAt = 0, fileId = '' } = {}) {
  const lines = String(raw || '').split(/\r?\n/);
  let cwd = '';
  let sessionId = fileId;
  let model = '';
  let started = 0;
  let updated = 0;
  const messages = [];

  for (const line of lines) {
    if (!line.trim()) continue;
    const row = safeJsonParse(line);
    if (!row || typeof row !== 'object') continue;
    const at = parseTimestamp(row.timestamp || row.payload?.timestamp, 0);
    if (at) {
      if (!started || at < started) started = at;
      if (at > updated) updated = at;
    }
    if (row.type === 'session_meta' && row.payload) {
      if (!cwd && typeof row.payload.cwd === 'string') cwd = row.payload.cwd.trim();
      if (!sessionId && typeof row.payload.id === 'string') sessionId = row.payload.id.trim();
      if (!sessionId && typeof row.payload.session_id === 'string') sessionId = row.payload.session_id.trim();
      continue;
    }
    if (row.type === 'turn_context' && typeof row.payload?.model === 'string' && row.payload.model.trim()) {
      model = row.payload.model.trim();
      continue;
    }
    if (row.type !== 'response_item' || row.payload?.type !== 'message') continue;
    const item = row.payload;
    if (item.isMeta || !['user', 'assistant'].includes(item.role)) continue;
    let text = extractTextBlocks(item.content ?? item.text);
    if (item.role === 'user') text = cleanCodexUserText(text);
    if (!text) continue;
    const prev = messages.at(-1);
    if (prev && prev.role === item.role && item.role === 'assistant') {
      prev.content = `${prev.content}\n\n${text}`.trim();
      if (model) prev.model = model;
      if (at) prev.at = at;
    } else {
      messages.push({
        role: item.role,
        content: text,
        ...(item.role === 'assistant' && { provider: 'codex', ...(model && { model }) }),
        ...(at && { at }),
      });
    }
  }

  return {
    sessionId,
    cwd,
    model: model || 'codex',
    started: started || fallbackAt,
    updated: updated || fallbackAt,
    messages,
  };
}

function parseAntigravityJsonl(raw, { fullRaw = '', fallbackAt = 0, brainId = '' } = {}) {
  const lines = String(raw || '').split(/\r?\n/);
  const fullLines = fullRaw ? String(fullRaw).split(/\r?\n/) : null;
  let model = '';
  let started = 0;
  let updated = 0;
  const messages = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line || !line.trim()) continue;
    let row = safeJsonParse(line);
    if (!row || typeof row !== 'object') continue;
    if (Array.isArray(row.truncated_fields) && row.truncated_fields.includes('content') && fullLines?.[i]) {
      const fullRow = safeJsonParse(fullLines[i]);
      if (fullRow && typeof fullRow === 'object') row = fullRow;
    }
    const at = parseTimestamp(row.created_at, 0);
    if (at) {
      if (!started || at < started) started = at;
      if (at > updated) updated = at;
    }
    if (row.type === 'USER_INPUT') {
      const text = cleanAgyUserText(typeof row.content === 'string' ? row.content : extractTextBlocks(row.content));
      if (text) messages.push({ role: 'user', content: text, ...(at && { at }) });
      continue;
    }
    if (row.type === 'PLANNER_RESPONSE') {
      if (typeof row.model === 'string' && row.model.trim()) model = row.model.trim();
      const text = typeof row.content === 'string' ? row.content.trim() : '';
      if (!text) continue;
      const prev = messages.at(-1);
      if (prev && prev.role === 'assistant') {
        prev.content = `${prev.content}\n\n${text}`.trim();
        if (model) prev.model = model;
        if (at) prev.at = at;
      } else {
        messages.push({
          role: 'assistant',
          content: text,
          provider: 'gemini',
          ...(model && { model }),
          ...(at && { at }),
        });
      }
    }
  }

  return {
    sessionId: brainId,
    model: model || 'gemini-4',
    started: started || fallbackAt,
    updated: updated || fallbackAt,
    messages,
  };
}

function collectJsonlFiles(roots, { maxDepth = 4, skipDirs = new Set(['subagents']) } = {}) {
  const out = [];
  const walk = (dir, depth) => {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!skipDirs.has(entry.name)) walk(full, depth + 1);
      } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        out.push(full);
      }
    }
  };
  for (const root of roots) walk(root, 0);
  return out;
}

class CloudHistoryIndex {
  constructor(opts = {}) {
    const home = opts.homeDir || os.homedir();
    const codexHome = opts.codexHome || process.env.CODEX_HOME || path.join(home, '.codex');
    this.claudeProjectsRoot = opts.claudeProjectsRoot || path.join(home, '.claude', 'projects');
    this.codexRoots = opts.codexRoots || ['sessions', 'archived_sessions'].map((d) => path.join(codexHome, d));
    this.agyBrainRoot = opts.agyBrainRoot || path.join(home, '.gemini', 'antigravity', 'brain');
    this.summaryCache = new Map();
    this.indexMap = new Map();
  }

  _cachedParse(key, stamp, builder) {
    const hit = this.summaryCache.get(key);
    if (hit && hit.stamp === stamp) return hit.value;
    const value = builder();
    this.summaryCache.set(key, { stamp, value });
    return value;
  }

  _scanClaude() {
    let dirs = [];
    try {
      dirs = fs.readdirSync(this.claudeProjectsRoot, { withFileTypes: true })
        .filter((e) => e.isDirectory() && /genesis-src/i.test(e.name))
        .map((e) => path.join(this.claudeProjectsRoot, e.name));
    } catch {
      return [];
    }
    const files = collectJsonlFiles(dirs, { maxDepth: 2 });
    const out = [];
    for (const file of files) {
      let st;
      try { st = fs.statSync(file); } catch { continue; }
      if (!st.isFile() || st.size === 0 || st.size > 32 * 1024 * 1024) continue;
      const stamp = `${st.mtimeMs}:${st.size}`;
      const meta = this._cachedParse(`claude:${file}`, stamp, () => {
        const raw = safeReadText(file);
        if (!raw) return null;
        const stem = path.basename(file, '.jsonl');
        const parsed = parseClaudeJsonl(raw, { fallbackAt: st.mtimeMs, fileId: stem });
        if (!parsed.messages.length) return null;
        const firstUser = parsed.messages.find((m) => m.role === 'user')?.content || parsed.messages[0]?.content;
        const id = `ext:claude:${stem}`;
        return {
          id,
          agent: 'claude',
          model: parsed.model,
          started: parsed.started || st.mtimeMs,
          updated: parsed.updated || st.mtimeMs,
          count: parsed.messages.length,
          source: 'genesis-src',
          external: true,
          title: cleanTitle(firstUser, `Claude ${stem.slice(0, 8)}`),
          file,
        };
      });
      if (meta) {
        this.indexMap.set(meta.id, { kind: 'claude', ...meta });
        out.push(meta);
      }
    }
    return out;
  }

  _scanCodex() {
    const files = collectJsonlFiles(this.codexRoots, { maxDepth: 5 });
    const out = [];
    for (const file of files) {
      let st;
      try { st = fs.statSync(file); } catch { continue; }
      if (!st.isFile() || st.size === 0 || st.size > 32 * 1024 * 1024) continue;
      const stamp = `${st.mtimeMs}:${st.size}`;
      const meta = this._cachedParse(`codex:${file}`, stamp, () => {
        const raw = safeReadText(file);
        if (!raw) return null;
        const nl = raw.indexOf('\n');
        const head = nl >= 0 ? raw.slice(0, nl) : raw;
        const headJson = safeJsonParse(head);
        const cwd = String(headJson?.payload?.cwd || '');
        if (!GENESIS_CWD_RE.test(cwd)) return null;
        const stem = path.basename(file, '.jsonl');
        const parsed = parseCodexJsonl(raw, { fallbackAt: st.mtimeMs, fileId: stem });
        if (!parsed.messages.length) return null;
        const firstUser = parsed.messages.find((m) => m.role === 'user')?.content || parsed.messages[0]?.content;
        const id = `ext:codex:${parsed.sessionId || stem}`;
        return {
          id,
          agent: 'codex',
          model: parsed.model,
          started: parsed.started || st.mtimeMs,
          updated: parsed.updated || st.mtimeMs,
          count: parsed.messages.length,
          source: 'genesis-src',
          external: true,
          title: cleanTitle(firstUser, `Codex ${stem.slice(-8)}`),
          file,
        };
      });
      if (meta) {
        this.indexMap.set(meta.id, { kind: 'codex', ...meta });
        out.push(meta);
      }
    }
    return out;
  }

  _scanAntigravity() {
    let entries = [];
    try {
      entries = fs.readdirSync(this.agyBrainRoot, { withFileTypes: true }).filter((e) => e.isDirectory());
    } catch {
      return [];
    }
    const out = [];
    for (const entry of entries) {
      const file = path.join(this.agyBrainRoot, entry.name, '.system_generated', 'logs', 'transcript.jsonl');
      let st;
      try { st = fs.statSync(file); } catch { continue; }
      if (!st.isFile() || st.size === 0 || st.size > 32 * 1024 * 1024) continue;
      const stamp = `${st.mtimeMs}:${st.size}`;
      const meta = this._cachedParse(`agy:${file}`, stamp, () => {
        const raw = safeReadText(file);
        if (!raw || !DEFAULT_PROJECT_RE.test(raw)) return null;
        const parsed = parseAntigravityJsonl(raw, { fallbackAt: st.mtimeMs, brainId: entry.name });
        if (!parsed.messages.length) return null;
        const firstUser = parsed.messages.find((m) => m.role === 'user')?.content || parsed.messages[0]?.content;
        const id = `ext:gemini:${entry.name}`;
        return {
          id,
          agent: 'gemini',
          model: parsed.model,
          started: parsed.started || st.mtimeMs,
          updated: parsed.updated || st.mtimeMs,
          count: parsed.messages.length,
          source: 'genesis-src',
          external: true,
          title: cleanTitle(firstUser, `Antigravity ${entry.name.slice(0, 8)}`),
          file,
          fullFile: path.join(path.dirname(file), 'transcript_full.jsonl'),
        };
      });
      if (meta) {
        this.indexMap.set(meta.id, { kind: 'gemini', ...meta });
        out.push(meta);
      }
    }
    return out;
  }

  listSummaries({ agent = '' } = {}) {
    const want = String(agent || '').trim();
    const list = [];
    if (!want || want === 'gemini') list.push(...this._scanAntigravity());
    if (!want || want === 'claude') list.push(...this._scanClaude());
    if (!want || want === 'codex') list.push(...this._scanCodex());
    return list
      .map(({ file, fullFile, ...pub }) => pub)
      .sort((a, b) => b.updated - a.updated);
  }

  hasId(id) {
    return typeof id === 'string' && id.startsWith('ext:');
  }

  _ensureIndexed(id) {
    if (this.indexMap.has(id)) return this.indexMap.get(id);
    const kind = id.split(':')[1] || '';
    this.listSummaries({ agent: kind });
    return this.indexMap.get(id) || null;
  }

  getSessionMeta(id) {
    const entry = this._ensureIndexed(id);
    if (!entry) return null;
    const { file, fullFile, ...pub } = entry;
    return pub;
  }

  readMessages(id) {
    const entry = this._ensureIndexed(id);
    if (!entry?.file) return [];
    const raw = safeReadText(entry.file);
    if (!raw) return [];
    if (entry.kind === 'claude') return parseClaudeJsonl(raw, { fallbackAt: entry.updated }).messages;
    if (entry.kind === 'codex') return parseCodexJsonl(raw, { fallbackAt: entry.updated }).messages;
    if (entry.kind === 'gemini') {
      const fullRaw = entry.fullFile && fs.existsSync(entry.fullFile) ? safeReadText(entry.fullFile) : '';
      return parseAntigravityJsonl(raw, { fullRaw, fallbackAt: entry.updated, brainId: id }).messages;
    }
    return [];
  }
}

function safeFileSlug(title, fallback = 'chat') {
  const s = String(title || '').replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
  return s || fallback;
}

function formatSessionExport(meta, messages, format = 'md') {
  const fmt = String(format || 'md').toLowerCase() === 'json' ? 'json' : 'md';
  const title = String(meta?.title || meta?.customTitle || 'Диалог ALTAI:RE').trim();
  const agent = String(meta?.agent || meta?.provider || 'local');
  const providerTitle = PROVIDER_TITLES[agent] || agent;
  const rows = (Array.isArray(messages) ? messages : [])
    .filter((m) => m && typeof (m.content ?? m.text) === 'string' && String(m.content ?? m.text).trim())
    .map((m) => ({
      role: m.role === 'user' ? 'user' : 'assistant',
      content: String(m.content ?? m.text).trim(),
      ...(m.provider && { provider: m.provider }),
      ...(m.model && { model: m.model }),
      ...(m.actualModel && { actualModel: m.actualModel }),
      ...(m.at && { at: m.at }),
    }));
  const slug = safeFileSlug(title, `altai-${agent}`);

  if (fmt === 'json') {
    const payload = {
      id: meta?.id || '',
      title,
      agent,
      providerLabel: providerTitle,
      ...(meta?.model && { model: meta.model }),
      ...(meta?.source && { source: meta.source }),
      exportedAt: new Date().toISOString(),
      messages: rows,
    };
    return {
      ok: true,
      format: 'json',
      mime: 'application/json',
      filename: `${slug}.json`,
      content: JSON.stringify(payload, null, 2),
      count: rows.length,
    };
  }

  const metaParts = [
    providerTitle,
    meta?.model && `модель: ${meta.model}`,
    meta?.source && `источник: ${meta.source}`,
    meta?.updated && `обновлено: ${new Date(meta.updated).toLocaleString('ru-RU')}`,
  ].filter(Boolean).join(' · ');

  const blocks = [`# ${title}`, metaParts ? `_${metaParts}_` : ''];
  for (const row of rows) {
    const who = row.role === 'user'
      ? 'Вы'
      : [PROVIDER_TITLES[row.provider] || row.provider || providerTitle, row.actualModel || row.model].filter(Boolean).join(' · ');
    const stamp = row.at ? ` (${new Date(row.at).toLocaleString('ru-RU')})` : '';
    blocks.push(`## ${who}${stamp}\n\n${row.content}`);
  }
  return {
    ok: true,
    format: 'md',
    mime: 'text/markdown',
    filename: `${slug}.md`,
    content: blocks.filter(Boolean).join('\n\n'),
    count: rows.length,
  };
}

module.exports = {
  CloudHistoryIndex,
  PROVIDER_TITLES,
  parseClaudeJsonl,
  parseCodexJsonl,
  parseAntigravityJsonl,
  formatSessionExport,
  normalizeExternalModel,
};
