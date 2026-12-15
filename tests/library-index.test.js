'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const lib = require('../src/main/library-index');
const { ToolHarness } = require('../src/main/tool-harness');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'libidx-'));

/** A minimal ZIM: header, mime list, directory entries and the path pointer list (no clusters needed). */
function writeZim(file, entries) {
  const mimes = Buffer.from('text/html\0image/png\0\0');
  const dirents = entries.map((e) => {
    const names = Buffer.from(`${e.path}\0${e.title || ''}\0`);
    const head = Buffer.alloc(e.redirect !== undefined ? 12 : 16);
    head.writeUInt16LE(e.redirect !== undefined ? 0xffff : e.mime, 0);
    head[3] = e.ns.charCodeAt(0);
    if (e.redirect !== undefined) head.writeUInt32LE(e.redirect, 8);
    return Buffer.concat([head, names]);
  });
  const header = Buffer.alloc(80);
  let pos = 80 + mimes.length;
  const ptrs = Buffer.alloc(entries.length * 8);
  dirents.forEach((d, i) => { ptrs.writeBigUInt64LE(BigInt(pos), i * 8); pos += d.length; });
  header.writeUInt32LE(72173914, 0);
  header.writeUInt16LE(6, 4);
  header.writeUInt32LE(entries.length, 24);
  header.writeBigUInt64LE(BigInt(pos), 32);
  header.writeBigUInt64LE(80n, 56);
  fs.writeFileSync(file, Buffer.concat([header, mimes, ...dirents, ptrs]));
}

test('reads articles and redirects straight from a ZIM directory', () => {
  const file = path.join(tmp(), 'demo_en_all_2026-01.zim');
  writeZim(file, [
    { ns: 'C', mime: 0, path: 'Myocardial_infarction', title: 'Myocardial infarction' },
    { ns: 'C', path: 'Heart_attack', title: 'Heart attack', redirect: 0 },
    { ns: 'C', mime: 1, path: 'img.png' },
  ]);
  const e = lib.readZimDirectory(file);
  assert.deepEqual(e.map((x) => [x.mime, x.path, x.title, x.redirect]), [
    ['text/html', 'Myocardial_infarction', 'Myocardial infarction', null],
    ['redirect', 'Heart_attack', 'Heart attack', 0],
    ['image/png', 'img.png', 'img.png', null],
  ]);
});

test('picks the newest edition of each wanted book, in the wanted order', () => {
  const dir = tmp();
  for (const f of ['nhs.uk_en_medicines_2025-12.zim', 'nhs.uk_en_medicines_2026-09b.zim', 'wikipedia_en_medicine_maxi_2026-10.zim', 'other_en_all_2026-01.zim']) fs.writeFileSync(path.join(dir, f), '');
  assert.equal(lib.shortName('wikipedia_en_medicine_maxi_2026-10.zim'), 'wikipedia_en_medicine');
  assert.deepEqual(lib.pickBooks(dir, ['wikipedia_en_medicine', 'nhs.uk_en_medicines', 'missing']).map((b) => b.name),
    ['wikipedia_en_medicine_maxi_2026-10', 'nhs.uk_en_medicines_2026-09b']);
});

const directories = {
  a: [
    { ns: 'C', mime: 'text/html', path: 'Myocardial_infarction', title: 'Myocardial infarction', redirect: null },
    { ns: 'C', mime: 'redirect', path: 'Heart_attack', title: 'Heart attack', redirect: 0 },
    { ns: 'C', mime: 'redirect', path: 'MI', title: 'MI', redirect: 1 }, // a redirect to a redirect
    { ns: 'C', mime: 'text/html', path: 'Angina', title: 'Angina', redirect: null },
    { ns: 'C', mime: 'text/html', path: 'Heart_attack_signs', title: 'Heart attack signs', redirect: null }, // a stand-in page
  ],
  b: [
    { ns: 'C', mime: 'text/html', path: 'mi.html', title: 'Myocardial Infarction', redirect: null }, // same title: a second source
    { ns: 'C', mime: 'text/html', path: 'battery.html', title: 'Button batteries', redirect: null },
    { ns: 'M', mime: 'text/plain', path: 'Title', title: 'Title', redirect: null },
  ],
};
const books = [{ name: 'a_2026-01', file: 'a' }, { name: 'b_2026-01', file: 'b' }];

test('a title met again in a later book becomes a second source, redirects become aliases', () => {
  const cards = lib.planCards(books, { readDirectory: (f) => directories[f] });
  assert.equal(cards.length, 4);
  assert.deepEqual(cards[0], { t: 'Myocardial infarction', s: [[0, 'Myocardial_infarction'], [1, 'mi.html']], a: ['Heart attack', 'MI'] });
  assert.match(lib.documentOf(cards[0], 'Lead text.'), /^search_document: Myocardial infarction\nHeart attack; MI\nLead text\.$/);
});

test('the lead skips chrome a site repeats on many pages', () => {
  const page = (body) => `<header><p>Skip to main content of this very official website, please.</p></header><p>An official website of the government. Here is how you know it is official.</p><p>Updated by: Doctor ${body.length}, MD, reviewed and approved by the editors.</p><p>${body}</p>`;
  const pages = ['Chest pain is discomfort felt anywhere along the front of the body.', 'Angina is a type of chest pain caused by reduced blood flow to the heart.', 'Button batteries can burn through the esophagus within two hours.', 'Paracetamol is a common painkiller used to treat aches and pain.'].map(page);
  const chrome = lib.siteChrome(pages);
  assert.equal(lib.leadOf(pages[1], 600, chrome), 'Angina is a type of chest pain caused by reduced blood flow to the heart.');
  assert.equal(lib.leadOf('<table><p>Infobox row that is long enough to count here.</p></table><p>Real text that is long enough to be a lead<sup>[1]</sup>.</p>'), 'Real text that is long enough to be a lead.');
});

// deterministic fake vectors: each document/query lights the axes of the words it contains
const AXES = [['heart', 'сердц', 'myocard'], ['angina'], ['battery', 'батаре']]; // ru and en words share an axis
const fakeEmbed = async (inputs) => inputs.map((s) => {
  const v = new Array(lib.DIMS).fill(0);
  AXES.forEach((words, i) => { if (words.some((w) => s.toLowerCase().includes(w))) v[i] = 1; });
  v[lib.DIMS - 1] = 0.1;
  const n = Math.hypot(...v);
  return v.map((x) => x / n);
});
const fakeFetch = async (url) => ({
  ok: true,
  text: async () => (url.endsWith('/Heart_attack_signs')
    ? `<meta http-equiv="refresh" content="0;URL='./Myocardial_infarction#Signs_and_symptoms'" />`
    : `<p>Lead for ${decodeURIComponent(url.split('/').pop())}, a page in the book.</p>`),
});

test('builds an index of pointers only, resumes after a stop, and finds by alias, meaning and words', async () => {
  const outDir = tmp();
  const readDirectory = (f) => directories[f];
  let calls = 0;
  const stopAfterOne = async (inputs) => { if (++calls > 1) throw new Error('stop'); return fakeEmbed(inputs); };
  await assert.rejects(lib.buildIndex({ books, outDir, batch: 2, readDirectory, fetchImpl: fakeFetch, embed: stopAfterOne }));
  assert.equal(fs.statSync(path.join(outDir, 'vectors.i8')).size, 2 * lib.DIMS);
  const embedded = [];
  const meta = await lib.buildIndex({ books, outDir, batch: 2, readDirectory, fetchImpl: fakeFetch, embed: async (x) => { embedded.push(...x); return fakeEmbed(x); } });
  assert.equal(meta.count, 4);
  assert.equal(embedded.length, 1, 'after the stop only Button batteries is encoded: the stand-in gets no vector');
  const stored = fs.readFileSync(path.join(outDir, 'cards.jsonl'), 'utf8');
  assert.doesNotMatch(stored, /Lead for/, 'no article text is stored');

  const byAlias = await lib.searchIndex(['heart attack'], { dir: outDir, embed: fakeEmbed, isFree: async () => true });
  assert.equal(byAlias.hits[0].title, 'Myocardial infarction');
  assert.deepEqual(byAlias.hits[0].how.sort(), ['meaning', 'title']);
  assert.equal(byAlias.hits[0].link, '/content/a_2026-01/Myocardial_infarction');
  assert.deepEqual(byAlias.hits[0].also, ['/content/b_2026-01/mi.html']);

  const viaStandIn = await lib.searchIndex(['heart attack signs'], { dir: outDir, embed: fakeEmbed, isFree: async () => true });
  assert.equal(viaStandIn.hits[0].title, 'Myocardial infarction — Signs and symptoms');
  assert.equal(viaStandIn.hits[0].link, '/content/a_2026-01/Myocardial_infarction#Signs_and_symptoms');
  assert.ok(!viaStandIn.hits.some((h) => h.title === 'Heart attack signs'), 'the stand-in is no card of its own');

  const fullText = async (q, names) => (q.includes('battery') ? [{ link: `/content/${names[1]}/battery%2Ehtml` }] : []);
  const mixed = await lib.searchIndex(['проглотил батарейку', 'swallowed battery'], { dir: outDir, embed: fakeEmbed, isFree: async () => true, fullText });
  assert.equal(mixed.hits[0].title, 'Button batteries');
  assert.deepEqual(mixed.hits[0].how.sort(), ['meaning', 'words']);

  const busy = await lib.searchIndex('MI', { dir: outDir, embed: fakeEmbed, isFree: async () => false });
  assert.equal(busy.meaning, false);
  assert.deepEqual(busy.hits.map((h) => h.title), ['Myocardial infarction']);

  assert.equal((await lib.searchIndex('x', { dir: tmp() })).reason, 'no_index');
});

test('a stand-in found in an older index is marked without encoding, and a section link reads from its heading', async () => {
  const dir = tmp();
  const cards = [{ t: 'Penicillin', s: [[0, 'Penicillin']], a: [] }, { t: 'Allergic to penicillin', s: [[0, 'Allergic_to_penicillin']], a: [] }];
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ books: ['w_2026-01'], count: 2 }));
  fs.writeFileSync(path.join(dir, 'cards.jsonl'), `${cards.map((c) => JSON.stringify(c)).join('\n')}\n`);
  fs.writeFileSync(path.join(dir, 'vectors.i8'), Buffer.alloc(2 * lib.DIMS, 5));
  const fetchImpl = async (url) => ({ ok: true, text: async () => (url.includes('Allergic') ? `<meta http-equiv="refresh" content="0;URL='./Penicillin#Side_effects'" />` : '<p>Penicillin is an antibiotic used for many infections.</p>') });
  assert.deepEqual(await lib.markStandIns(dir, { fetchImpl }), { marked: 1, standIns: 1 });
  const vectors = fs.readFileSync(path.join(dir, 'vectors.i8'));
  assert.ok(vectors.subarray(lib.DIMS).every((x) => x === 0) && vectors[0] === 5);
  const hit = (await lib.searchIndex('allergic to penicillin', { dir, isFree: async () => false })).hits[0];
  assert.equal(hit.link, '/content/w_2026-01/Penicillin#Side_effects');

  const text = 'Penicillin\nAn antibiotic.\nMedical uses\nMany.\nSide effects\nRash and allergy.';
  const out = await lib.readArticle(hit.link, async () => text, 40);
  assert.match(out, /…\nSide effects\nRash and allergy\.$/);
});

test('the library tools come with medical questions and return pointers', async () => {
  let asked;
  const harness = new ToolHarness({
    librarySearch: async (queries) => { asked = queries; return { ok: true, hits: [{ title: 'Angina', book: 'a_2026-01', link: '/content/a_2026-01/Angina', also: [], how: ['meaning'] }] }; },
    libraryRead: async (link) => `text of ${link}`,
    obsidianSearch: async () => [], // a core tool, so a casual turn has something left after pruning
  });
  const names = harness.getTools({ userText: 'болит в груди, отдаёт в руку — что это?' }).map((t) => t.name);
  assert.ok(names.includes('library_search') && names.includes('library_read'));
  assert.ok(!harness.getTools({ userText: 'привет, как дела?' }).map((t) => t.name).includes('library_search'));
  const tools = harness.getTools({});
  const search = tools.find((t) => t.name === 'library_search');
  const out = await search.execute({ queries: ['боль в груди', 'angina'] });
  assert.deepEqual(asked, ['боль в груди', 'angina']);
  assert.match(out.output, /1\. Angina \[a_2026-01\]\n {3}\/content\/a_2026-01\/Angina/);
  const read = await tools.find((t) => t.name === 'library_read').execute({ link: '/content/a_2026-01/Angina' });
  assert.equal(read.output, 'text of /content/a_2026-01/Angina');
});
