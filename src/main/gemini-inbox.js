'use strict';
// Gemini Exporter inbox -> Obsidian notes.
// The browser extension (Live Save) writes one Markdown file per Gemini chat into
// <vault>/_inbox/gemini. This module turns each of them into one note under
// <vault>/GENESIS/Из Gemini/exporter, keyed by the chat id: a chat that already has a
// note (made by this module, or by the old WebView pull, whose note carries the chat
// URL) is updated in place, never duplicated. Inbox files are never deleted.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const INBOX_REL = path.join('_inbox', 'gemini');
const NOTES_REL = path.join('GENESIS', 'Из Gemini');
const NEW_NOTES_SUB = 'exporter';
const RUN_EVERY_MS = 6 * 60 * 60 * 1000; // 4 times a day
const FIRST_RUN_DELAY_MS = 2 * 60 * 1000;

function splitFrontmatter(text) {
  const src = String(text || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const m = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(src);
  if (!m) return { meta: {}, body: src };
  const meta = {};
  for (const line of m[1].split('\n')) {
    const kv = /^([A-Za-z][\w-]*)\s*:\s*(.*)$/.exec(line);
    if (!kv) continue;
    let v = kv[2].trim();
    if (/^".*"$/.test(v)) { try { v = JSON.parse(v); } catch { v = v.slice(1, -1); } }
    else if (/^'.*'$/.test(v)) v = v.slice(1, -1);
    meta[kv[1]] = v;
  }
  return { meta, body: src.slice(m[0].length) };
}

// The chat id from a Gemini address: https://gemini.google.com/app/<id> or .../u/<n>/app/<id>.
// Any other host gives no id, so an export of another service never lands on a Gemini note.
function idFromUrl(raw) {
  let u;
  try { u = new URL(String(raw).trim()); } catch { return ''; }
  if (u.protocol !== 'https:' || u.hostname.toLowerCase() !== 'gemini.google.com' || u.port || u.username) return '';
  const m = /^(?:\/u\/\d+)?\/app\/([0-9a-f]{16})\/?$/i.exec(u.pathname);
  return m ? m[1].toLowerCase() : '';
}

function chatIdOf(meta) {
  // A url that is not a Gemini chat address marks the file as someone else's: no id at all.
  const url = String(meta.url || '').trim();
  const fromUrl = url ? idFromUrl(url) : '';
  if (url && !fromUrl) return '';
  // Ignore malformed IDs, but never choose between two valid conflicting IDs.
  const ids = new Set([meta.gemini_id, meta.id, fromUrl]
    .map((v) => String(v || '').trim().toLowerCase())
    .filter((id) => /^[0-9a-f]{16}$/.test(id)));
  return ids.size === 1 ? [...ids][0] : '';
}

// errors: read failures are collected here, not dropped. A missing top folder is normal
// (no inbox or no notes yet) and is not an error.
function listMd(dir, errors = [], top = true) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) {
    if (!(top && e.code === 'ENOENT')) errors.push(`${dir}: ${e.message}`);
    return [];
  }
  const out = [];
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...listMd(full, errors, false));
    else if (e.isFile() && /\.md$/i.test(e.name)) out.push(full);
  }
  return out;
}

// Only notes of Gemini chats are indexed: a note that names another provider is never
// a target, even with a matching id.
function indexNotes(notesDir, errors) {
  const byId = new Map();
  for (const file of listMd(notesDir, errors)) {
    let meta;
    try { ({ meta } = splitFrontmatter(fs.readFileSync(file, 'utf8'))); } catch (e) {
      errors.push(`${file}: ${e.message}`);
      continue;
    }
    if (meta.provider && meta.provider !== 'gemini') continue;
    const id = chatIdOf(meta);
    if (id && !byId.has(id)) byId.set(id, file);
  }
  return byId;
}

function safeName(title, id, { fullId = false } = {}) {
  const clean = String(title || 'Без названия')
    .replace(/[\\/:*?"<>|#^[\]\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ').trim().slice(0, 80).replace(/[. ]+$/, '') || 'Без названия';
  return `${clean} (${fullId ? id : id.slice(-6)}).md`;
}

const q = (v) => JSON.stringify(String(v));

function renderNote({ meta, body, id, sourceName }) {
  const title = meta.title || 'Без названия';
  const lines = [
    '---',
    `title: ${q(title)}`,
    `gemini_id: ${q(id)}`,
    `url: ${q(`https://gemini.google.com/app/${id}`)}`,
    'source: "gemini-exporter"',
    `inbox_file: ${q(sourceName)}`,
  ];
  if (meta.date) lines.push(`created: ${q(meta.date)}`);
  if (meta.updated) lines.push(`updated: ${q(meta.updated)}`);
  lines.push('tags:', '  - gemini', '---', '');
  return `${lines.join('\n')}\n${body.replace(/^\n+/, '').trimEnd()}\n`;
}

// A junction or symlink anywhere between the vault and the note could send the write
// outside GENESIS/Из Gemini. Each existing step must resolve to where it claims to be.
function assertNotRedirected(vaultRoot, target) {
  const realVault = fs.realpathSync(vaultRoot);
  const rel = path.relative(vaultRoot, target);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || (!rel.startsWith(NOTES_REL + path.sep) && rel !== NOTES_REL)) {
    throw new Error(`refusing to write outside ${NOTES_REL}: ${rel}`);
  }
  const same = (a, b) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);
  let step = vaultRoot;
  for (const part of rel.split(path.sep)) {
    step = path.join(step, part);
    if (!fs.existsSync(step)) break;
    const expected = path.join(realVault, path.relative(vaultRoot, step));
    if (!same(fs.realpathSync(step), expected)) throw new Error(`refusing to write through a redirected path: ${path.relative(vaultRoot, step)}`);
  }
}

// The note is first written in full to a temporary file next to it (not .md, so neither
// Obsidian nor indexNotes sees it), flushed to disk, and only then put in place. A failed
// write leaves the old note as it was and no temporary file behind.
// replace: the target is swapped by rename (this also cuts a hard link instead of writing
// through it). Otherwise the target must not exist: link fails with EEXIST, like 'wx'.
function writeNote(target, text, { replace }) {
  const tmp = path.join(path.dirname(target), `.${path.basename(target)}.${process.pid}-${crypto.randomBytes(4).toString('hex')}.tmp`);
  try {
    const fd = fs.openSync(tmp, 'wx');
    try {
      fs.writeFileSync(fd, text, 'utf8');
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    if (replace) fs.renameSync(tmp, target);
    else fs.linkSync(tmp, target);
  } finally {
    try { fs.unlinkSync(tmp); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  }
}

const hash = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
// A missing or unreadable date is unknown (null), not the start of 1970: it never proves an
// export newer than a note.
// Date.parse keeps only milliseconds, so two dates that differ in microseconds would look
// equal. The fraction of a second is kept as its digits and compared apart from the rest.
const time = (v) => {
  const s = String(v || '');
  const m = /(:\d{2})\.(\d+)/.exec(s);
  const t = Date.parse(m ? s.replace(m[0], m[1]) : s);
  return Number.isFinite(t) ? { t, frac: m ? m[2].replace(/0+$/, '') : '' } : null;
};
// -1, 0 or 1; an unknown date (null) sorts before any known one.
const cmpTime = (a, b) => {
  if (!a || !b) return (a ? 1 : 0) - (b ? 1 : 0);
  if (a.t !== b.t) return a.t < b.t ? -1 : 1;
  const n = Math.max(a.frac.length, b.frac.length);
  const fa = a.frac.padEnd(n, '0');
  const fb = b.frac.padEnd(n, '0');
  return fa === fb ? 0 : (fa < fb ? -1 : 1);
};

function importInbox(vaultRoot, { now = () => new Date() } = {}) {
  const inboxDir = path.join(vaultRoot, INBOX_REL);
  const notesDir = path.join(vaultRoot, NOTES_REL);
  const report = { at: now().toISOString(), created: [], updated: [], unchanged: 0, skipped: [], superseded: [], held: [], errors: [] };
  const files = listMd(inboxDir, report.errors).sort();
  if (!files.length) return report;
  const indexErrors = [];
  const byId = indexNotes(notesDir, indexErrors);
  report.errors.push(...indexErrors.map((m) => `index: ${m}`));
  // Several inbox files of one chat (e.g. renamed in Gemini): only the newest one is used,
  // ties broken by file name, so two exports never take turns rewriting the note.
  const newest = new Map();
  for (const file of files) {
    const sourceName = path.relative(inboxDir, file).replace(/\\/g, '/');
    try {
      const { meta, body } = splitFrontmatter(fs.readFileSync(file, 'utf8'));
      const id = chatIdOf(meta);
      if (!id || (meta.provider && meta.provider !== 'gemini')) { report.skipped.push(sourceName); continue; }
      const prev = newest.get(id);
      const order = prev ? cmpTime(time(prev.meta.updated), time(meta.updated)) : 0;
      if (prev && (order > 0 || (order === 0 && prev.sourceName > sourceName))) {
        report.superseded.push(sourceName);
        continue;
      }
      if (prev) report.superseded.push(prev.sourceName);
      newest.set(id, { meta, body, sourceName });
    } catch (e) {
      report.errors.push(`${sourceName}: ${e.message}`);
    }
  }
  for (const [id, { meta, body, sourceName }] of newest) {
    try {
      const text = renderNote({ meta, body, id, sourceName });
      const existing = byId.get(id);
      if (existing) {
        const old = fs.readFileSync(existing, 'utf8');
        if (hash(old) === hash(text)) { report.unchanged += 1; continue; }
        const oldMeta = splitFrontmatter(old).meta;
        // Only overwrite after proving the export is newer. A missing date or a
        // different body with the same date leaves the existing note intact.
        const oldT = time(oldMeta.updated);
        const newT = time(meta.updated);
        if (oldT === null || newT === null || cmpTime(oldT, newT) === 0) { report.held.push(sourceName); continue; }
        if (cmpTime(oldT, newT) > 0) { report.unchanged += 1; continue; }
        assertNotRedirected(vaultRoot, existing);
        writeNote(existing, text, { replace: true });
        report.updated.push(path.relative(vaultRoot, existing).replace(/\\/g, '/'));
      } else {
        // A note that could not be read may be this chat's: creating one now could make a
        // second note of the chat. Wait for a run where the whole index reads.
        if (indexErrors.length) { report.held.push(sourceName); continue; }
        const dir = path.join(notesDir, NEW_NOTES_SUB);
        assertNotRedirected(vaultRoot, dir);
        fs.mkdirSync(dir, { recursive: true });
        assertNotRedirected(vaultRoot, dir);
        // Short name first; if another chat already took it (same title, same last 6 id
        // characters), the full id makes the name unique. A new note never overwrites a file.
        let target = path.join(dir, safeName(meta.title, id));
        try {
          writeNote(target, text, { replace: false });
        } catch (e) {
          if (e.code !== 'EEXIST') throw e;
          target = path.join(dir, safeName(meta.title, id, { fullId: true }));
          writeNote(target, text, { replace: false });
        }
        byId.set(id, target);
        report.created.push(path.relative(vaultRoot, target).replace(/\\/g, '/'));
      }
    } catch (e) {
      report.errors.push(`${sourceName}: ${e.message}`);
    }
  }
  return report;
}

// In-app schedule: shortly after start, then every 6 hours.
function start({ vaultRoot, log = () => {} }) {
  const run = () => {
    try {
      const root = typeof vaultRoot === 'function' ? vaultRoot() : vaultRoot;
      if (!root || !fs.existsSync(path.join(root, INBOX_REL))) return;
      const r = importInbox(root);
      if (r.created.length || r.updated.length || r.errors.length) {
        log(`[gemini-inbox] +${r.created.length} ~${r.updated.length} =${r.unchanged} !${r.errors.length}`);
      }
    } catch (e) { log(`[gemini-inbox] ${e.message}`); }
  };
  const first = setTimeout(run, FIRST_RUN_DELAY_MS);
  const every = setInterval(run, RUN_EVERY_MS);
  first.unref?.(); every.unref?.();
  return () => { clearTimeout(first); clearInterval(every); };
}

module.exports = { importInbox, start, splitFrontmatter, chatIdOf, safeName, INBOX_REL, NOTES_REL };

if (require.main === module) {
  const i = process.argv.indexOf('--vault');
  const vault = i > 0 ? process.argv[i + 1] : 'D:\\Obsidian\\C.A.P.R.I';
  const r = importInbox(vault);
  process.stdout.write(`${JSON.stringify(r)}\n`);
  process.exitCode = r.errors.length ? 1 : 0;
}
