'use strict';

// Pointer cards into NOMAD's offline books (Kiwix ZIM): a meaning index without copies.
// A card is a title, its redirect aliases and where the article lives (/content/<book>/<path>); beside it only
// a 768-number vector (Nomic v2, int8). No article text is stored: at build time the lead paragraph is read from
// kiwix-serve, encoded and dropped; at answer time the model opens the article itself through kiwix.read.
// The ZIM directory is read straight from the file (entries are not compressed), so nothing extra is installed.

const fs = require('node:fs');
const path = require('node:path');

const MODEL = 'nomic-embed-text-v2-moe:latest';
const OLLAMA = 'http://127.0.0.1:11434';
const DIMS = 768; // Nomic v2 full width: 256 (Matryoshka) lost Russian→English matches (pilot 2026-12-15: rank 3 vs 33)
const ZIM_MAGIC = 72173914;
const MAX_ALIASES = 24;
const EMBED_ALIASES = 12;
const LEAD_CHARS = 600;

// The medical shelf, most trusted first: a title met again in a later book adds a source, not a card.
const MEDICAL_BOOKS = Object.freeze([
  'mdwiki_en_all',
  'wikipedia_en_medicine',
  'medlineplus.gov_en_all',
  'nhs.uk_en_medicines',
  'wwwnc.cdc.gov_en_all',
  'libretexts.org_en_med',
]);

// ---------- ZIM directory ----------

function readAt(fd, size, pos) {
  const buf = Buffer.alloc(size);
  const n = fs.readSync(fd, buf, 0, size, pos);
  return buf.subarray(0, n);
}

function readMimes(fd, pos) {
  const mimes = [];
  for (let size = 4096; ; size *= 4) {
    const buf = readAt(fd, size, pos);
    mimes.length = 0;
    let i = 0;
    let done = false;
    while (i < buf.length) {
      const j = buf.indexOf(0, i);
      if (j < 0) break;
      if (j === i) { done = true; break; }
      mimes.push(buf.toString('utf8', i, j));
      i = j + 1;
    }
    if (done || buf.length < size) return mimes;
  }
}

/** Every directory entry of a ZIM: [{ ns, mime, path, title, redirect }] (redirect: the target's entry index). */
function readZimDirectory(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const h = readAt(fd, 80, 0);
    if (h.length < 80 || h.readUInt32LE(0) !== ZIM_MAGIC) throw new Error(`не ZIM: ${file}`);
    const count = h.readUInt32LE(24);
    const pathPtrPos = Number(h.readBigUInt64LE(32));
    const mimes = readMimes(fd, Number(h.readBigUInt64LE(56)));
    const ptrs = readAt(fd, count * 8, pathPtrPos);
    const entries = new Array(count);
    for (let k = 0; k < count; k++) {
      const pos = Number(ptrs.readBigUInt64LE(k * 8));
      for (let size = 1024; ; size *= 4) {
        const d = readAt(fd, size, pos);
        const mime = d.readUInt16LE(0);
        const redirect = mime === 0xffff;
        const at = redirect ? 12 : 16;
        const a = d.indexOf(0, at);
        const b = a < 0 ? -1 : d.indexOf(0, a + 1);
        if (b < 0 && d.length === size) continue; // a very long path/title: read more
        const p = d.toString('utf8', at, a);
        entries[k] = {
          ns: String.fromCharCode(d[3]),
          mime: redirect ? 'redirect' : (mimes[mime] || ''),
          path: p,
          title: (b < 0 ? '' : d.toString('utf8', a + 1, b)) || p,
          redirect: redirect ? d.readUInt32LE(8) : null,
        };
        break;
      }
    }
    return entries;
  } finally {
    fs.closeSync(fd);
  }
}

const isContent = (e) => e && (e.ns === 'C' || e.ns === 'A');
const isArticle = (e) => isContent(e) && /^text\/html\b/.test(e.mime);

// ---------- books on disk ----------

/** The short catalog name of a ZIM file name: 'wikipedia_en_medicine_maxi_2026-10.zim' → 'wikipedia_en_medicine'. */
function shortName(file) {
  return path.basename(String(file), '.zim').replace(/_\d{4}-\d{2}[a-z]?$/i, '').replace(/_(maxi|mini|nopic)$/i, '');
}

/** The newest edition of each wanted book in zimDir, in the wanted order: [{ short, name, file }]. */
function pickBooks(zimDir, wanted = MEDICAL_BOOKS) {
  const files = fs.readdirSync(zimDir).filter((f) => f.toLowerCase().endsWith('.zim'));
  return wanted.map((short) => {
    const name = files.filter((f) => shortName(f) === short).map((f) => f.slice(0, -4)).sort().at(-1);
    return name ? { short, name, file: path.join(zimDir, `${name}.zim`) } : null;
  }).filter(Boolean);
}

// ---------- text helpers ----------

/** A title/alias as a lookup key: lower case, ё→е, no punctuation, no site boilerplate. */
function keyOf(s) {
  return String(s || '')
    .replace(/\s+[-–|:]\s+(?:nhs|medlineplus\b.*)$/i, '')
    .toLowerCase().replace(/ё/g, 'е').replace(/_/g, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

const decode = (s) => s.replace(/&nbsp;|&#160;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
  .replace(/&#39;|&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n))).replace(/&amp;/g, '&');

/** The page's paragraphs as plain text (site chrome, infoboxes, tables and footnote marks left out). */
function paragraphsOf(html) {
  const body = String(html || '')
    .replace(/<(script|style|table|figure|sup|noscript|header|nav|footer|aside)\b[\s\S]*?<\/\1>/gi, ' ');
  const out = [];
  for (const [, inner] of body.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)) {
    const text = decode(inner.replace(/<[^>]+>/g, '')).replace(/\[\d+\]/g, '').replace(/\s+/g, ' ').replace(/\s+([.,;:!?])/g, '$1').trim();
    if (text.length >= 40) out.push(text);
  }
  return out;
}

// a repeated paragraph, or a repeated opening ("Updated by: <name>…") — either marks site chrome
const chromeKeys = (p) => [p.slice(0, 120).toLowerCase(), `^${p.slice(0, 12).toLowerCase()}`];

/** Paragraphs a site repeats on many pages (banners, notices): found from a sample, not from a hand list. */
function siteChrome(pages) {
  const seen = new Map();
  for (const html of pages) for (const k of new Set(paragraphsOf(html).flatMap(chromeKeys))) seen.set(k, (seen.get(k) || 0) + 1);
  const floor = Math.max(3, Math.ceil(pages.length / 4));
  return new Set([...seen].filter(([, n]) => n >= floor).map(([k]) => k));
}

/** The article's opening paragraphs, without the site's repeated chrome. */
function leadOf(html, max = LEAD_CHARS, chrome = new Set()) {
  let out = '';
  for (const p of paragraphsOf(html)) {
    if (chromeKeys(p).some((k) => chrome.has(k))) continue;
    out += (out ? ' ' : '') + p;
    if (out.length >= max) break;
  }
  return out.slice(0, max);
}

const linkOf = (book, p) => `/content/${book}/${String(p).split('/').map(encodeURIComponent).join('/')}`;

/**
 * Where a stand-in page leads: some books keep "redirects to a section" as tiny HTML pages with a meta refresh
 * ("Allergic to penicillin" → Penicillin#Side_effects). Returns the target path inside the book (with #section)
 * or null for a real article.
 */
function refreshTarget(html, pagePath) {
  const m = /<meta[^>]+http-equiv=["']?refresh["']?[^>]*content=["'][^"']*?url=\s*'?([^"'>]+)/i.exec(String(html || '').slice(0, 2000));
  if (!m) return null;
  try {
    const base = new URL(`zim://book/${String(pagePath).split('/').map(encodeURIComponent).join('/')}`);
    const to = new URL(m[1].trim(), base);
    if (to.host !== 'book') return null;
    return decodeURIComponent(to.pathname.slice(1)) + (to.hash ? decodeURIComponent(to.hash) : '');
  } catch {
    return null;
  }
}

// ---------- vectors ----------

function shrink(row) {
  const v = row.slice(0, DIMS);
  let n = 0;
  for (const x of v) n += x * x;
  n = Math.sqrt(n) || 1;
  return v.map((x) => x / n);
}

/** Nomic v2 through Ollama; gpu=false keeps it on the CPU beside the resident brain. */
async function ollamaEmbed(input, { gpu = false, threads = 2, signal, fetchImpl = fetch } = {}) {
  const res = await fetchImpl(`${OLLAMA}/api/embed`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: MODEL, input, keep_alive: '60s', options: gpu ? {} : { num_gpu: 0, num_thread: threads } }),
    signal,
    redirect: 'error',
  });
  if (!res.ok) throw new Error(`Nomic недоступен (${res.status})`);
  const { embeddings } = await res.json();
  if (!Array.isArray(embeddings) || embeddings.length !== input.length) throw new Error('Nomic вернул не те векторы');
  return embeddings.map(shrink);
}

/** Ollama holds one model at a time here: never push another one out for a query. */
async function embedderFree(fetchImpl = fetch) {
  try {
    const res = await fetchImpl(`${OLLAMA}/api/ps`, { signal: AbortSignal.timeout(800), redirect: 'error' });
    return res.ok && (await res.json()).models.every(({ model, name }) => (model || name) === MODEL);
  } catch {
    return false;
  }
}

// ---------- build ----------

/** The cards of the given books, deduplicated by title across books, with their redirect aliases. */
function planCards(books, { readDirectory = readZimDirectory } = {}) {
  const cards = [];
  const byKey = new Map();
  books.forEach((book, b) => {
    const entries = readDirectory(book.file);
    const cardOf = new Map(); // entry index → card index
    entries.forEach((e, i) => {
      if (!isArticle(e)) return;
      const key = keyOf(e.title);
      if (!key) return;
      let c = byKey.get(key);
      if (c === undefined) {
        c = cards.push({ t: e.title, s: [], a: [] }) - 1;
        byKey.set(key, c);
      }
      if (!cards[c].s.some(([bb]) => bb === b)) cards[c].s.push([b, e.path]);
      cardOf.set(i, c);
    });
    entries.forEach((e) => {
      if (!isContent(e) || e.redirect === null) return;
      let target = e.redirect;
      for (let hop = 0; hop < 3 && entries[target]?.redirect !== null && entries[target]?.redirect !== undefined; hop++) target = entries[target].redirect;
      const c = cardOf.get(target);
      if (c === undefined) return;
      const card = cards[c];
      const k = keyOf(e.title);
      if (!k || k === keyOf(card.t) || card.a.length >= MAX_ALIASES || card.a.some((x) => keyOf(x) === k)) return;
      card.a.push(e.title.replace(/_/g, ' '));
    });
  });
  return cards;
}

function documentOf(card, lead) {
  const aliases = card.a.slice(0, EMBED_ALIASES).join('; ');
  return `search_document: ${card.t}${aliases ? `\n${aliases}` : ''}${lead ? `\n${lead}` : ''}`;
}

/**
 * Builds (or resumes) the index in outDir: meta.json, cards.jsonl, vectors.i8. Resumable: the plan is
 * deterministic for the same ZIM files, so a restart continues after the last stored vector.
 */
async function buildIndex({
  books, outDir, kiwixUrl = 'http://127.0.0.1:8090', gpu = true, batch = 32, concurrency = 8,
  fetchImpl = fetch, embed = (input) => ollamaEmbed(input, { gpu, threads: 8, fetchImpl }),
  readDirectory = readZimDirectory, onProgress = () => {}, signal,
} = {}) {
  if (!books?.length) throw new Error('нет книг для индекса');
  fs.mkdirSync(outDir, { recursive: true });
  const cards = planCards(books, { readDirectory });
  const fingerprint = { model: MODEL, dims: DIMS, books: books.map((b) => b.name), count: cards.length };
  const progressFile = path.join(outDir, 'progress.json');
  const cardsFile = path.join(outDir, 'cards.jsonl');
  const vectorsFile = path.join(outDir, 'vectors.i8');
  fs.rmSync(path.join(outDir, 'meta.json'), { force: true });

  let done = 0;
  try {
    const was = JSON.parse(fs.readFileSync(progressFile, 'utf8'));
    if (JSON.stringify(was) === JSON.stringify(fingerprint)) done = Math.floor(fs.statSync(vectorsFile).size / DIMS);
  } catch {}
  if (!done) {
    fs.writeFileSync(cardsFile, '');
    fs.writeFileSync(vectorsFile, Buffer.alloc(0));
  } else {
    // cards.jsonl may be a batch ahead of the vectors if a run stopped between the two writes
    const lines = fs.readFileSync(cardsFile, 'utf8').split('\n').filter(Boolean).slice(0, done);
    fs.writeFileSync(cardsFile, lines.length ? `${lines.join('\n')}\n` : '');
  }
  fs.writeFileSync(progressFile, JSON.stringify(fingerprint));

  const page = async (b, p) => {
    try {
      const res = await fetchImpl(`${kiwixUrl}${linkOf(books[b].name, p)}`, { signal: AbortSignal.timeout(20000), redirect: 'error' });
      return res.ok ? await res.text() : '';
    } catch {
      return ''; // title and aliases still make a usable pointer
    }
  };
  // each book's repeated chrome, from up to 40 of its pages spread over the book
  const chrome = await Promise.all(books.map(async (_, b) => {
    const own = cards.filter((c) => c.s[0][0] === b);
    const step = Math.max(1, Math.floor(own.length / 40));
    const sample = own.filter((_, i) => i % step === 0).slice(0, 40);
    return siteChrome(await Promise.all(sample.map((c) => page(b, c.s[0][1]))));
  }));
  const lead = async (card) => {
    const [b, p] = card.s[0];
    const html = await page(b, p);
    const go = refreshTarget(html, p);
    if (go) card.r = go; // a stand-in: its title becomes an alias of the target, it gets no vector of its own
    return go ? '' : leadOf(html, LEAD_CHARS, chrome[b]);
  };

  const started = Date.now();
  const startDone = done;
  while (done < cards.length) {
    if (signal?.aborted) throw new Error('остановлено');
    const slice = cards.slice(done, done + batch);
    const leads = [];
    for (let i = 0; i < slice.length; i += concurrency) leads.push(...await Promise.all(slice.slice(i, i + concurrency).map(lead)));
    const real = slice.map((c, i) => (c.r ? -1 : i)).filter((i) => i >= 0);
    const vectors = real.length ? await embed(real.map((i) => documentOf(slice[i], leads[i]))) : [];
    const bytes = Buffer.alloc(slice.length * DIMS); // stand-ins keep a zero vector
    vectors.forEach((v, k) => v.forEach((x, j) => { bytes.writeInt8(Math.max(-127, Math.min(127, Math.round(x * 127))), real[k] * DIMS + j); }));
    fs.appendFileSync(cardsFile, `${slice.map((c) => JSON.stringify(c)).join('\n')}\n`);
    fs.appendFileSync(vectorsFile, bytes);
    done += slice.length;
    const rate = (done - startDone) / Math.max(1, (Date.now() - started) / 1000);
    onProgress({ done, total: cards.length, rate, etaSec: Math.round((cards.length - done) / Math.max(rate, 0.01)) });
  }
  const meta = { version: 1, ...fingerprint, built: new Date().toISOString(), aliases: cards.reduce((n, c) => n + c.a.length, 0) };
  fs.writeFileSync(path.join(outDir, 'meta.json'), JSON.stringify(meta, null, 2));
  fs.rmSync(progressFile, { force: true });
  return meta;
}

/**
 * Marks stand-in pages in an existing index without encoding anything: reads each card's page from Kiwix,
 * and a meta-refresh page gets its target in card.r and a zero vector. No GPU needed.
 */
async function markStandIns(dir, { kiwixUrl = 'http://127.0.0.1:8090', fetchImpl = fetch, concurrency = 16, onProgress = () => {} } = {}) {
  const metaFile = path.join(dir, 'meta.json');
  const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
  const cardsFile = path.join(dir, 'cards.jsonl');
  const cards = fs.readFileSync(cardsFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const marked = [];
  for (let i = 0; i < cards.length; i += concurrency) {
    await Promise.all(cards.slice(i, i + concurrency).map(async (c, k) => {
      if (c.r) return;
      const [b, p] = c.s[0];
      try {
        const res = await fetchImpl(`${kiwixUrl}${linkOf(meta.books[b], p)}`, { signal: AbortSignal.timeout(20000), redirect: 'error' });
        const go = res.ok ? refreshTarget(await res.text(), p) : null;
        if (go) { c.r = go; marked.push(i + k); }
      } catch {}
    }));
    onProgress({ done: Math.min(i + concurrency, cards.length), total: cards.length, marked: marked.length });
  }
  const fd = fs.openSync(path.join(dir, 'vectors.i8'), 'r+');
  try {
    const zero = Buffer.alloc(DIMS);
    for (const i of marked) fs.writeSync(fd, zero, 0, DIMS, i * DIMS);
  } finally {
    fs.closeSync(fd);
  }
  fs.writeFileSync(cardsFile, `${cards.map((c) => JSON.stringify(c)).join('\n')}\n`);
  meta.standIns = cards.filter((c) => c.r).length;
  fs.writeFileSync(metaFile, JSON.stringify(meta, null, 2));
  return { marked: marked.length, standIns: meta.standIns };
}

/** An article's text for the model; a #section link starts at that section's heading. */
async function readArticle(link, read, chars = 8000) {
  const [page, section = ''] = String(link || '').split('#');
  if (!section) return read(page, chars);
  const text = await read(page, 400000);
  let heading = section;
  try { heading = decodeURIComponent(section); } catch {}
  heading = heading.replace(/_/g, ' ').trim();
  const at = heading ? text.search(new RegExp(`(^|\\n|\\s)${heading.replace(/[.*+?^${}()|[\]\\]/g, '\\// ---------- search ----------')}\\s*(\\n|$)`, 'i')) : -1;
  return at > 0 ? `${text.slice(0, 600).trim()}\n…\n${text.slice(at, at + chars).trim()}` : text.slice(0, chars);
}

// ---------- search ----------

const loaded = new Map();

/** The built index in dir (cached; reloaded when meta.json changes). null when there is none yet. */
function loadIndex(dir) {
  const metaFile = path.join(dir, 'meta.json');
  let stat;
  try { stat = fs.statSync(metaFile); } catch { return null; }
  const was = loaded.get(dir);
  if (was && was.mtime === stat.mtimeMs) return was.index;
  const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
  const cards = fs.readFileSync(path.join(dir, 'cards.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const raw = fs.readFileSync(path.join(dir, 'vectors.i8'));
  const vectors = new Int8Array(raw.buffer, raw.byteOffset, Math.min(raw.length, cards.length * DIMS));
  const keys = new Map();
  const anchors = new Map(); // key → #section, for titles that came from a stand-in
  const byPath = new Map();
  cards.forEach((c, i) => {
    if (c.r) return;
    c.s.forEach(([b, p]) => byPath.set(`${b}\t${p}`, i));
    for (const s of [c.t, ...c.a]) {
      const k = keyOf(s);
      if (k && !keys.has(k)) keys.set(k, i);
    }
  });
  cards.forEach((c, i) => {
    if (!c.r) return;
    const [b] = c.s[0];
    const [to, section = ''] = c.r.split('#');
    let target = byPath.get(`${b}\t${to}`);
    if (target === undefined) { // the target is no card here: keep the stand-in, aimed at the real page
      c.s = [[b, to]];
      c.f = section;
      delete c.r;
      target = i;
    } else {
      c.go = target;
    }
    for (const s of [c.t, ...c.a]) {
      const k = keyOf(s);
      if (!k || keys.has(k)) continue;
      keys.set(k, target);
      if (section) anchors.set(k, section);
    }
  });
  const index = { meta, cards, vectors, keys, anchors, count: Math.min(cards.length, Math.floor(vectors.length / DIMS)) };
  loaded.set(dir, { mtime: stat.mtimeMs, index });
  return index;
}

function topByVector(index, q, limit) {
  const { vectors, count } = index;
  const best = []; // [score, i], ascending, at most limit
  for (let i = 0; i < count; i++) {
    let s = 0;
    const o = i * DIMS;
    for (let j = 0; j < DIMS; j++) s += q[j] * vectors[o + j];
    s /= 127;
    if (best.length < limit) {
      best.push([s, i]);
      best.sort((a, b) => a[0] - b[0]);
    } else if (s > best[0][0]) {
      best[0] = [s, i];
      best.sort((a, b) => a[0] - b[0]);
    }
  }
  return best.reverse();
}

/** card index by its /content/<book>/<path> link, for merging full-text hits into cards */
function cardByLink(index) {
  if (!index.links) {
    index.links = new Map();
    index.cards.forEach((c, i) => c.s.forEach(([b, p]) => index.links.set(plainLink(linkOf(index.meta.books[b], p)), i)));
  }
  return index.links;
}

// Kiwix escapes links its own way: compare them unescaped
function plainLink(link) { try { return decodeURIComponent(link); } catch { return String(link); } }

/**
 * Pointers for a question in any language: { ok, hits: [{ title, link, book, also, how }] }.
 * queries: one or several phrasings (the user's words plus medical terms in English find the most). Each phrasing
 * is matched by title/redirect alias and by meaning; fullText (optional, Kiwix's own word search over the same
 * books) adds a third list. Lists are merged by reciprocal rank, so a card found several ways rises.
 */
async function searchIndex(queries, {
  dir, limit = 6, depth = 12, embed = ollamaEmbed, isFree = embedderFree, fullText = null,
} = {}) {
  const index = loadIndex(dir);
  if (!index) return { ok: false, reason: 'no_index', hits: [] };
  const list = [...new Set((Array.isArray(queries) ? queries : [queries]).map((q) => String(q || '').trim().slice(0, 300)).filter(Boolean))].slice(0, 4);
  if (!list.length) return { ok: true, hits: [] };
  const books = index.meta.books;
  const fused = new Map(); // card → { score, how:Set }
  const vote = (i, rank, how, section = '') => {
    if (index.cards[i].go !== undefined) {
      if (how === 'meaning') return; // a stand-in's zero vector says nothing
      i = index.cards[i].go;
    }
    const f = fused.get(i) || { score: 0, how: new Set(), section: '' };
    if (section && !f.section) f.section = section;
    f.score += 1 / (60 + rank) + (how === 'title' ? 0.02 : 0); // an exact title/alias is the surest pointer
    f.how.add(how);
    fused.set(i, f);
  };

  for (const q of list) {
    const k = keyOf(q);
    const exact = index.keys.get(k);
    if (exact !== undefined) vote(exact, 0, 'title', index.anchors.get(k));
  }
  let meaning = await isFree();
  if (meaning) {
    try {
      const vectors = await embed(list.map((q) => `search_query: ${q}`));
      for (const v of vectors) topByVector(index, v, depth).forEach(([, i], rank) => vote(i, rank, 'meaning'));
    } catch {
      meaning = false;
    }
  }
  if (typeof fullText === 'function') {
    const links = cardByLink(index);
    for (const q of list) {
      let rows = [];
      try { rows = await fullText(q, books); } catch {}
      rows.forEach((row, rank) => {
        const i = links.get(plainLink(row.link));
        if (i !== undefined) vote(i, rank, 'words');
      });
    }
  }

  const hits = [...fused].sort((a, b) => b[1].score - a[1].score).slice(0, limit).map(([i, f]) => {
    const c = index.cards[i];
    const [[b, p], ...rest] = c.s;
    const section = f.section || c.f || '';
    return {
      title: c.t + (section ? ` — ${section.replace(/_/g, ' ')}` : ''),
      link: linkOf(books[b], p) + (section ? `#${encodeURIComponent(section)}` : ''),
      book: books[b], also: rest.map(([bb, pp]) => linkOf(books[bb], pp)), how: [...f.how],
    };
  });
  return { ok: true, meaning, hits };
}

module.exports = {
  MODEL, DIMS, MEDICAL_BOOKS,
  readZimDirectory, shortName, pickBooks, keyOf, paragraphsOf, siteChrome, leadOf, linkOf, planCards, documentOf,
  refreshTarget, readArticle, ollamaEmbed, embedderFree, buildIndex, markStandIns, loadIndex, searchIndex,
};
