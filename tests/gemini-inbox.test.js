'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { importInbox, chatIdOf } = require('../src/main/gemini-inbox');

const exportMd = (id, title, updated, text) => `---\ntitle: ${JSON.stringify(title)}\nid: ${JSON.stringify(id)}\nprovider: "gemini"\nupdated: ${JSON.stringify(updated)}\ntags:\n  - gemini-export\n---\n\n# ${title}\n\n## 👤 You\n\n${text}\n`;

function vault() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-inbox-'));
  fs.mkdirSync(path.join(root, '_inbox', 'gemini'), { recursive: true });
  return root;
}
const put = (root, name, body) => fs.writeFileSync(path.join(root, '_inbox', 'gemini', name), body);

test('one chat becomes one note, a rerun changes nothing', () => {
  const root = vault();
  put(root, 'Chat_aaaaaa.md', exportMd('0123456789aaaaaa', 'Chat', '2026-12-19T10:00:00Z', 'hello'));
  const first = importInbox(root);
  assert.strictEqual(first.created.length, 1);
  const again = importInbox(root);
  assert.deepStrictEqual([again.created.length, again.updated.length, again.unchanged], [0, 0, 1]);
  const note = fs.readFileSync(path.join(root, first.created[0]), 'utf8');
  assert.match(note, /gemini_id: "0123456789aaaaaa"/);
  assert.match(note, /hello/);
});

test('a newer export updates the same note, even after a rename of the chat', () => {
  const root = vault();
  put(root, 'Chat_aaaaaa.md', exportMd('0123456789aaaaaa', 'Chat', '2026-12-19T10:00:00Z', 'v1'));
  const [file] = importInbox(root).created;
  put(root, 'Renamed_aaaaaa.md', exportMd('0123456789aaaaaa', 'Renamed', '2026-12-19T12:00:00Z', 'v2'));
  const r = importInbox(root);
  assert.deepStrictEqual(r.created, []);
  assert.deepStrictEqual(r.updated, [file]);
  assert.match(fs.readFileSync(path.join(root, file), 'utf8'), /v2/);
});

test('an older export never overwrites a newer note', () => {
  const root = vault();
  put(root, 'New_aaaaaa.md', exportMd('0123456789aaaaaa', 'Chat', '2026-12-19T12:00:00Z', 'new'));
  const [file] = importInbox(root).created;
  fs.rmSync(path.join(root, '_inbox', 'gemini', 'New_aaaaaa.md'));
  put(root, 'Old_aaaaaa.md', exportMd('0123456789aaaaaa', 'Chat', '2026-12-18T12:00:00Z', 'old'));
  importInbox(root);
  assert.match(fs.readFileSync(path.join(root, file), 'utf8'), /new/);
});

test('a note from the old WebView pull is matched by its chat URL', () => {
  const root = vault();
  const oldDir = path.join(root, 'GENESIS', 'Из Gemini', 'acc', 'chats');
  fs.mkdirSync(oldDir, { recursive: true });
  const oldFile = path.join(oldDir, 'old.md');
  fs.writeFileSync(oldFile, '---\nurl: "https://gemini.google.com/u/0/app/0123456789aaaaaa"\nupdated: "2026-12-14T08:00:00Z"\n---\nold body\n');
  put(root, 'Chat_aaaaaa.md', exportMd('0123456789aaaaaa', 'Chat', '2026-12-19T10:00:00Z', 'fresh'));
  const r = importInbox(root);
  assert.deepStrictEqual(r.created, []);
  assert.strictEqual(r.updated.length, 1);
  assert.match(fs.readFileSync(oldFile, 'utf8'), /fresh/);
});

test('files without a chat id or from another provider are skipped; inbox is kept', () => {
  const root = vault();
  put(root, 'note.md', '# no front matter');
  put(root, 'gpt.md', '---\nid: "abcdefabcdef1234"\nprovider: "chatgpt"\n---\nx');
  const r = importInbox(root);
  assert.strictEqual(r.skipped.length, 2);
  assert.strictEqual(fs.readdirSync(path.join(root, '_inbox', 'gemini')).length, 2);
});

test('chatIdOf reads id, gemini_id or the url', () => {
  assert.strictEqual(chatIdOf({ id: 'ABCDEF0123456789' }), 'abcdef0123456789');
  assert.strictEqual(chatIdOf({ url: 'https://gemini.google.com/app/abcdef0123456789?x' }), 'abcdef0123456789');
  assert.strictEqual(chatIdOf({ id: 'not-an-id' }), '');
});

test('two chats with the same title and the same id tail get two notes', () => {
  const root = vault();
  put(root, 'A_aaaaaa.md', exportMd('1111111111aaaaaa', 'Same', '2026-12-19T10:00:00Z', 'first'));
  put(root, 'B_aaaaaa.md', exportMd('2222222222aaaaaa', 'Same', '2026-12-19T10:00:00Z', 'second'));
  const r = importInbox(root);
  assert.deepStrictEqual([r.created.length, r.errors.length], [2, 0]);
  const bodies = r.created.map((f) => fs.readFileSync(path.join(root, f), 'utf8'));
  assert.ok(bodies.some((b) => b.includes('first')) && bodies.some((b) => b.includes('second')));
  assert.deepStrictEqual(importInbox(root).unchanged, 2);
});

test('two exports of one chat with the same date do not take turns rewriting the note', () => {
  const root = vault();
  put(root, 'Old name_aaaaaa.md', exportMd('0123456789aaaaaa', 'Old name', '2026-12-19T10:00:00Z', 'text A'));
  put(root, 'New name_aaaaaa.md', exportMd('0123456789aaaaaa', 'New name', '2026-12-19T10:00:00Z', 'text B'));
  const first = importInbox(root);
  assert.deepStrictEqual([first.created.length, first.superseded.length], [1, 1]);
  for (let i = 0; i < 2; i += 1) {
    const again = importInbox(root);
    assert.deepStrictEqual([again.created.length, again.updated.length, again.unchanged], [0, 0, 1]);
  }
});

test('a junction under GENESIS/Из Gemini that points outside the vault is refused', () => {
  const root = vault();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-outside-'));
  const notes = path.join(root, 'GENESIS', 'Из Gemini');
  fs.mkdirSync(notes, { recursive: true });
  fs.symlinkSync(outside, path.join(notes, 'exporter'), 'junction');
  put(root, 'Chat_aaaaaa.md', exportMd('0123456789aaaaaa', 'Chat', '2026-12-19T10:00:00Z', 'x'));
  const r = importInbox(root);
  assert.deepStrictEqual([r.created.length, r.errors.length], [0, 1]);
  assert.match(r.errors[0], /redirected/);
  assert.deepStrictEqual(fs.readdirSync(outside), []);
});

test('Altair start is guarded: main.js catches a throw from start, a failing run only logs', async () => {
  const mainJs = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'main.js'), 'utf8');
  assert.match(mainJs, /try \{\s*geminiInbox\.start\([^\n]*\);\s*\} catch \(err\) \{\s*console\.warn\('\[capri\] gemini inbox:', err\.message\);\s*\}/);
  const { start } = require('../src/main/gemini-inbox');
  const logs = [];
  const timers = [];
  const realSetTimeout = global.setTimeout;
  global.setTimeout = (fn) => { timers.push(fn); return { unref() {} }; };
  let stop;
  try {
    stop = start({ vaultRoot: () => { throw new Error('boom'); }, log: (m) => logs.push(m) });
  } finally { global.setTimeout = realSetTimeout; }
  assert.doesNotThrow(() => timers[0]());
  stop();
  assert.ok(logs.some((m) => m.includes('boom')));
});

test('a chat id must be exactly 16 hex characters', () => {
  assert.strictEqual(chatIdOf({ gemini_id: '0123456789abcdef' }), '0123456789abcdef');
  assert.strictEqual(chatIdOf({ id: '0123456789abcd' }), '');
  assert.strictEqual(chatIdOf({ id: '0123456789abcdef01' }), '');
  assert.strictEqual(chatIdOf({ url: 'https://gemini.google.com/app/0123456789abcdef01' }), '');
  const root = vault();
  put(root, 'short.md', exportMd('0123456789ab', 'Short', '2026-12-19T10:00:00Z', 'x'));
  const r = importInbox(root);
  assert.deepStrictEqual([r.created.length, r.skipped.length], [0, 1]);
});

test('a chat id from a url counts only on gemini.google.com', () => {
  assert.strictEqual(chatIdOf({ url: 'https://gemini.google.com/u/1/app/0123456789abcdef' }), '0123456789abcdef');
  assert.strictEqual(chatIdOf({ url: 'https://example.invalid/app/0123456789abcdef' }), '');
  assert.strictEqual(chatIdOf({ url: 'https://gemini.google.com.evil.test/app/0123456789abcdef' }), '');
  assert.strictEqual(chatIdOf({ url: 'https://evil.test/?next=https://gemini.google.com/app/0123456789abcdef' }), '');
  assert.strictEqual(chatIdOf({ url: 'http://gemini.google.com/app/0123456789abcdef' }), '');
  assert.strictEqual(chatIdOf({ url: 'https://user@gemini.google.com/app/0123456789abcdef' }), '');
  // an id next to a foreign url, or next to a Gemini url of another chat, is not trusted
  assert.strictEqual(chatIdOf({ id: '0123456789abcdef', url: 'https://example.invalid/app/0123456789abcdef' }), '');
  assert.strictEqual(chatIdOf({ id: '0123456789abcdef', url: 'https://gemini.google.com/app/fedcba9876543210' }), '');
  assert.strictEqual(chatIdOf({ id: '0123456789abcdef', url: 'https://gemini.google.com/app/0123456789abcdef' }), '0123456789abcdef');
});

test('a bad gemini_id does not hide a good id', () => {
  assert.strictEqual(chatIdOf({ gemini_id: 'invalid', id: '0123456789abcdef' }), '0123456789abcdef');
});

test('an export of another service with a look-alike url does not touch a Gemini note', () => {
  const root = vault();
  put(root, 'Chat_abcdef.md', exportMd('0123456789abcdef', 'Chat', '2026-12-19T10:00:00Z', 'gemini text'));
  const [file] = importInbox(root).created;
  put(root, 'other.md', '---\ntitle: "Other"\nupdated: "2026-12-20T10:00:00Z"\nurl: "https://example.invalid/app/0123456789abcdef"\n---\nforeign text\n');
  const r = importInbox(root);
  assert.deepStrictEqual([r.updated.length, r.skipped], [0, ['other.md']]);
  assert.match(fs.readFileSync(path.join(root, file), 'utf8'), /gemini text/);
});

test('a failed update leaves the old note whole and no temporary file behind', () => {
  const root = vault();
  put(root, 'Chat_aaaaaa.md', exportMd('0123456789aaaaaa', 'Chat', '2026-12-19T10:00:00Z', 'v1'));
  const [file] = importInbox(root).created;
  const before = fs.readFileSync(path.join(root, file), 'utf8');
  put(root, 'Chat_aaaaaa.md', exportMd('0123456789aaaaaa', 'Chat', '2026-12-19T12:00:00Z', 'v2'));
  for (const name of ['fsyncSync', 'renameSync']) {
    const real = fs[name];
    fs[name] = () => { throw Object.assign(new Error(`${name} failed`), { code: 'EIO' }); };
    let r;
    try { r = importInbox(root); } finally { fs[name] = real; }
    assert.deepStrictEqual([r.updated.length, r.errors.length], [0, 1], name);
    assert.strictEqual(fs.readFileSync(path.join(root, file), 'utf8'), before, name);
    assert.deepStrictEqual(fs.readdirSync(path.dirname(path.join(root, file))), [path.basename(file)], name);
  }
  assert.match(fs.readFileSync(path.join(root, importInbox(root).updated[0]), 'utf8'), /v2/);
});

test('a new note is written through a temporary file and never over an existing one', () => {
  const root = vault();
  put(root, 'Chat_aaaaaa.md', exportMd('0123456789aaaaaa', 'Chat', '2026-12-19T10:00:00Z', 'x'));
  const real = fs.linkSync;
  fs.linkSync = () => { throw Object.assign(new Error('link failed'), { code: 'EIO' }); };
  let r;
  try { r = importInbox(root); } finally { fs.linkSync = real; }
  assert.deepStrictEqual([r.created.length, r.errors.length], [0, 1]);
  const dir = path.join(root, 'GENESIS', 'Из Gemini', 'exporter');
  assert.deepStrictEqual(fs.readdirSync(dir), []);
  assert.strictEqual(importInbox(root).created.length, 1);
  assert.deepStrictEqual(fs.readdirSync(dir).filter((n) => !n.endsWith('.md')), []);
});

test('updating a note that is a hard link does not change the file outside the vault', () => {
  const root = vault();
  const outside = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-outside-')), 'outside.md');
  fs.writeFileSync(outside, '---\ngemini_id: "0123456789aaaaaa"\nupdated: "2026-12-01T00:00:00Z"\n---\noutside\n');
  const notes = path.join(root, 'GENESIS', 'Из Gemini');
  fs.mkdirSync(notes, { recursive: true });
  fs.linkSync(outside, path.join(notes, 'linked.md'));
  put(root, 'Chat_aaaaaa.md', exportMd('0123456789aaaaaa', 'Chat', '2026-12-19T10:00:00Z', 'fresh'));
  const r = importInbox(root);
  assert.strictEqual(r.updated.length, 1);
  assert.match(fs.readFileSync(outside, 'utf8'), /outside/);
  assert.match(fs.readFileSync(path.join(notes, 'linked.md'), 'utf8'), /fresh/);
});

test('a note or folder that cannot be read while indexing is reported and makes no second note', () => {
  for (const fail of ['readFileSync', 'readdirSync']) {
    const root = vault();
    const sub = path.join(root, 'GENESIS', 'Из Gemini', 'acc');
    fs.mkdirSync(sub, { recursive: true });
    const note = path.join(sub, 'old.md');
    fs.writeFileSync(note, '---\ngemini_id: "0123456789aaaaaa"\nupdated: "2026-12-01T00:00:00Z"\n---\nold\n');
    put(root, 'Chat_aaaaaa.md', exportMd('0123456789aaaaaa', 'Chat', '2026-12-19T10:00:00Z', 'fresh'));
    const real = fs[fail];
    const target = fail === 'readFileSync' ? note : sub;
    fs[fail] = function (p, ...rest) {
      if (path.resolve(String(p)) === path.resolve(target)) throw Object.assign(new Error('access denied'), { code: 'EACCES' });
      return real.call(this, p, ...rest);
    };
    let r;
    try { r = importInbox(root); } finally { fs[fail] = real; }
    assert.strictEqual(r.created.length, 0, fail);
    assert.ok(r.errors.some((m) => m.includes('access denied')), fail);
    assert.deepStrictEqual(r.held, ['Chat_aaaaaa.md'], fail);
    const after = importInbox(root);
    assert.deepStrictEqual([after.created.length, after.updated.length, after.errors.length], [0, 1, 0], fail);
    assert.match(fs.readFileSync(note, 'utf8'), /fresh/, fail);
  }
});

test('a note of another provider with the same id is never rewritten', () => {
  const root = vault();
  const notes = path.join(root, 'GENESIS', 'Из Gemini');
  fs.mkdirSync(notes, { recursive: true });
  const other = path.join(notes, 'gpt.md');
  const otherText = '---\nid: "0123456789abcdef"\nprovider: "chatgpt"\nupdated: "2026-12-01T00:00:00Z"\n---\nchatgpt text\n';
  fs.writeFileSync(other, otherText);
  put(root, 'Chat_abcdef.md', exportMd('0123456789abcdef', 'Chat', '2026-12-19T10:00:00Z', 'gemini text'));
  const r = importInbox(root);
  assert.deepStrictEqual([r.updated.length, r.created.length], [0, 1]);
  assert.strictEqual(fs.readFileSync(other, 'utf8'), otherText);
  assert.match(fs.readFileSync(path.join(root, r.created[0]), 'utf8'), /gemini text/);
});

test('an export with no or a bad date never replaces a note', () => {
  for (const noteDate of [undefined, '2026-12-19T10:00:00Z']) {
    for (const exportDate of [undefined, 'not a date']) {
      const root = vault();
      const notes = path.join(root, 'GENESIS', 'Из Gemini');
      fs.mkdirSync(notes, { recursive: true });
      const note = path.join(notes, 'chat.md');
      const noteText = `---\ngemini_id: "0123456789aaaaaa"\n${noteDate ? `updated: "${noteDate}"\n` : ''}---\nkept text\n`;
      fs.writeFileSync(note, noteText);
      put(root, 'Chat_aaaaaa.md', `---\ntitle: "Chat"\nid: "0123456789aaaaaa"\nprovider: "gemini"\n${exportDate ? `updated: "${exportDate}"\n` : ''}---\nother text\n`);
      const r = importInbox(root);
      const where = `note ${noteDate}, export ${exportDate}`;
      assert.deepStrictEqual([r.updated.length, r.created.length, r.held], [0, 0, ['Chat_aaaaaa.md']], where);
      assert.strictEqual(fs.readFileSync(note, 'utf8'), noteText, where);
    }
  }
});

test('a dated export does not replace a note with an unknown or equal date', () => {
  for (const date of [undefined, 'not a date', '2026-12-19T10:00:00Z']) {
    const root = vault();
    const notes = path.join(root, 'GENESIS', 'Из Gemini');
    fs.mkdirSync(notes, { recursive: true });
    const note = path.join(notes, 'chat.md');
    const before = `---\ngemini_id: "0123456789aaaaaa"\n${date ? `updated: "${date}"\n` : ''}---\nkept body\n`;
    fs.writeFileSync(note, before);
    put(root, 'Chat_aaaaaa.md', exportMd('0123456789aaaaaa', 'Chat', '2026-12-19T10:00:00Z', 'dated'));
    const r = importInbox(root);
    assert.deepStrictEqual([r.created, r.updated, r.held], [[], [], ['Chat_aaaaaa.md']]);
    assert.strictEqual(fs.readFileSync(note, 'utf8'), before);
  }
});

test('dates that differ only in microseconds are told apart', () => {
  const older = '2026-12-20T10:00:00.123100Z';
  const newer = '2026-12-20T10:00:00.123900Z';
  const id = '0123456789aaaaaa';
  // an existing note with the older date is updated by the newer export
  let root = vault();
  const notes = path.join(root, 'GENESIS', 'Из Gemini');
  fs.mkdirSync(notes, { recursive: true });
  const note = path.join(notes, 'chat.md');
  fs.writeFileSync(note, `---\ngemini_id: "${id}"\nupdated: "${older}"\n---\nold body\n`);
  put(root, 'Chat_aaaaaa.md', exportMd(id, 'Chat', newer, 'newer text'));
  let r = importInbox(root);
  assert.deepStrictEqual([r.created, r.held, r.updated.length], [[], [], 1]);
  assert.match(fs.readFileSync(note, 'utf8'), /newer text/);
  // and the older export never replaces the newer note
  fs.writeFileSync(note, `---\ngemini_id: "${id}"\nupdated: "${newer}"\n---\nnew body\n`);
  put(root, 'Chat_aaaaaa.md', exportMd(id, 'Chat', older, 'older text'));
  r = importInbox(root);
  assert.deepStrictEqual([r.updated, r.held, r.unchanged], [[], [], 1]);
  assert.match(fs.readFileSync(note, 'utf8'), /new body/);
  // among two exports of one chat the newer wins, whatever the file names
  root = vault();
  put(root, 'A.md', exportMd(id, 'Chat', newer, 'newer text'));
  put(root, 'B.md', exportMd(id, 'Chat', older, 'older text'));
  r = importInbox(root);
  assert.deepStrictEqual(r.superseded, ['B.md']);
  assert.strictEqual(r.created.length, 1);
  assert.match(fs.readFileSync(path.join(root, r.created[0]), 'utf8'), /newer text/);
  // trailing zeros of the fraction do not make a date newer
  fs.rmSync(path.join(root, '_inbox', 'gemini', 'A.md'));
  fs.rmSync(path.join(root, '_inbox', 'gemini', 'B.md'));
  put(root, 'C.md', exportMd(id, 'Chat', '2026-12-20T10:00:00.1239000Z', 'same date other text'));
  r = importInbox(root);
  assert.deepStrictEqual([r.updated, r.held], [[], ['C.md']]);
});

test('conflicting valid chat IDs are skipped, even if one matches the URL', () => {
  const id = '0123456789aaaaaa';
  const conflicting = '0123456789bbbbbb';
  assert.strictEqual(chatIdOf({ id, gemini_id: conflicting }), '');
  assert.strictEqual(chatIdOf({ id, gemini_id: conflicting, url: `https://gemini.google.com/app/${id}` }), '');
  assert.strictEqual(chatIdOf({ id, gemini_id: id.toUpperCase() }), id);
  const root = vault();
  put(root, 'Conflict.md', exportMd(id, 'Chat', '2026-12-19T10:00:00Z', 'text')
    .replace('\nprovider:', `\ngemini_id: "${conflicting}"\nprovider:`));
  const r = importInbox(root);
  assert.deepStrictEqual([r.created, r.updated, r.skipped], [[], [], ['Conflict.md']]);
});

test('main.js loads the module inside try/catch: a throw from require only warns', () => {
  const mainJs = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'main.js'), 'utf8');
  assert.doesNotMatch(mainJs, /^const geminiInbox = require\(/m);
  const block = /^let geminiInbox = null;\ntry \{\n  geminiInbox = require\('\.\/gemini-inbox'\);\n\} catch \(err\) \{\n[^\n]*\n\}\n/m.exec(mainJs.replace(/\r\n/g, '\n'));
  assert.ok(block, 'the require of gemini-inbox is not wrapped in try/catch');
  const warned = [];
  const load = new Function('require', 'console', `${block[0]}\nreturn geminiInbox;`);
  let mod;
  assert.doesNotThrow(() => { mod = load(() => { throw new Error('cannot load'); }, { warn: (...a) => warned.push(a.join(' ')) }); });
  assert.strictEqual(mod, null);
  assert.ok(warned.some((m) => m.includes('cannot load')));
});
