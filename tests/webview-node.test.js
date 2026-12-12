'use strict';

// Her WebView node (2026-12-09): restarted after a job only when big, idle and not shown to you.
const test = require('node:test');
const assert = require('node:assert');
const W = require('../src/main/webview-node');

const fakeEntry = (extra = {}) => ({ proc: { pid: 1, stdin: { write() {}, end() {} }, exitCode: 0 }, port: 1, users: 0, visible: false, ready: Promise.resolve(1), ...extra });

test('guard keeps a small, a busy or a shown browser; restarts a big idle one', async () => {
  W._running.set('main', fakeEntry());
  assert.deepEqual(await W.guard('main', {}, { memoryMB: () => 300 }), { restarted: false, mb: 300 });
  W._running.set('main', fakeEntry({ users: 1 }));
  assert.equal((await W.guard('main', {}, { memoryMB: () => 5000 })).restarted, false);
  W._running.set('main', fakeEntry({ visible: true }));
  assert.equal((await W.guard('main', {}, { memoryMB: () => 5000 })).restarted, false);
  W._running.set('main', fakeEntry());
  let started = 0;
  const res = await W.guard('main', { exe: process.execPath }, {
    memoryMB: () => 1200, gapMs: 0,
    spawnImpl: () => { started++; return { pid: 2, stdin: { write() {}, end() {} }, stdout: { setEncoding() {}, on() {} }, on() {} }; },
    fetchImpl: async () => ({ ok: true }),
  });
  assert.equal(res.restarted, true); assert.equal(started, 1);
  W._running.clear();
});

test('the Tor node has its own port and goes through Tor', () => {
  assert.notEqual(W.NODES.tor.port, W.NODES.main.port);
  assert.match(W.NODES.tor.proxy, /^socks5:\/\/127\.0\.0\.1:9050$/);
});

test('a background check stays off the desktop until the user opens it', async (t) => {
  const { humanPass, showBrowser, remoteBrowser } = require('../src/main/browser');
  const shown = []; const asked = [];
  const visited = [];
  const anchor = {
    async goto(url) { visited.push(url); },
    async evaluate() { return { title: 'Reddit', text: 'x'.repeat(500) }; },
  };
  const page = { async evaluate() { return { title: 'Just a moment...', text: 'Checking your browser' }; } };
  t.mock.method(W, 'ensure', async () => 19440);
  t.mock.method(W, 'show', (w) => { shown.push(w); return true; });
  t.mock.method(W, 'hide', () => assert.fail('completion must not hide the desktop'));
  t.mock.method(W, 'remote', async (_node, _what, _body, opts) => opts.page);
  const url = 'https://www.reddit.com/r/x';
  const ok = await humanPass({ anchor, webview: 'main' }, page, url, async (r) => {
    asked.push(r);
    if (!r.open) return;
    assert.deepEqual(shown, []);
    assert.equal(await remoteBrowser({}, 'frame', {}), page);
    assert.deepEqual(visited, []);
    assert.deepEqual(shown, []);
    await showBrowser({});
  }, 200, { pollMs: 5 });
  assert.equal(ok, true);
  assert.deepEqual(shown, ['main']);
  assert.deepEqual(visited, [url]);
  assert.equal(asked[0].open, true); assert.equal(asked[0].host, 'www.reddit.com');
  assert.equal(asked.at(-1).open, false); assert.equal(asked.at(-1).passed, true);
});

test('an unattended check expires without changing the open window', async (t) => {
  const { humanPass } = require('../src/main/browser');
  const asked = [];
  t.mock.method(W, 'show', () => assert.fail('background check raised the window'));
  t.mock.method(W, 'hide', () => assert.fail('background check hid the window'));
  const anchor = { async goto() {}, async evaluate() { return { title: 'Attention Required', text: 'captcha' }; } };
  const ok = await humanPass({ anchor, webview: 'main' }, anchor, 'https://x.example', async (r) => asked.push(r), 30, { pollMs: 5 });
  assert.equal(ok, false); assert.equal(asked.at(-1).open, false);
});

test('WebView2 sign-in uses the hidden anchor and work opens a native background tab', async (t) => {
  const browser = require('../src/main/browser');
  const seen = [];
  const anchor = {
    url: () => 'about:blank',
    setExtraHTTPHeaders: async () => {},
    goto: async (url) => { seen.push(['navigate-anchor', url]); },
  };
  const taskPage = {
    goto: async () => {},
    evaluate: async () => ({ kind: 'searx', rows: [] }),
    close: async () => {},
  };
  const bc = {
    pages: async () => [anchor],
    newPage: async (opts) => { seen.push(['new-page', opts]); return taskPage; },
  };
  t.mock.method(W, 'ensure', async () => 19440);
  t.mock.method(W, 'newTab', async (node) => { seen.push(['native-tab', node]); return taskPage; });
  t.mock.method(W, 'guard', async () => {});
  t.mock.method(W, 'show', (node) => { seen.push(['show', node]); return true; });
  const opts = {
    engine: 'webview',
    connect: async () => ({ pages: bc.pages, defaultBrowserContext: () => bc, disconnect() {} }),
  };
  const session = await browser.openSession(opts);
  try { await session.search('example'); } finally { await session.close(); }
  assert.deepEqual(seen, [['native-tab', 'main']]);
  assert.equal(await browser.openForSignIn('https://signin.example/', opts), true);
  assert.deepEqual(seen.slice(1), [['navigate-anchor', 'https://signin.example/']]);
});

test('opening the Hub panel keeps the browser alive without sending a native show command', async () => {
  const writes = [];
  W._running.set('main', fakeEntry({ proc: { stdin: { write: (line) => writes.push(line) } } }));
  try {
    assert.equal(W.show('main'), true);
    assert.deepEqual(writes, []);
    assert.equal(W.isVisible('main'), true);
    assert.equal((await W.guard('main', {}, { memoryMB: () => 5000 })).restarted, false);
    W.hide('main');
    assert.equal(W.isVisible('main'), false);
  } finally { W._running.clear(); }
});

test('a provider tab is shared across concurrent sessions and kept through a sign-in redirect', async (t) => {
  const browser = require('../src/main/browser');
  const anchor = { url: () => 'about:blank', setExtraHTTPHeaders: async () => {} };
  const tab = { url: () => 'https://accounts.example/sign-in', goto: async () => {} };
  let created = 0;
  t.mock.method(W, 'ensure', async () => 19440);
  t.mock.method(W, 'newTab', async () => { created++; return tab; });
  const bc = { pages: async () => [anchor, ...(created ? [tab] : [])] };
  const opts = {
    engine: 'webview', keepServiceTabs: true,
    connect: async () => ({ pages: bc.pages, defaultBrowserContext: () => bc, disconnect() {} }),
  };
  const [a, b] = await Promise.all([browser.openSession(opts), browser.openSession(opts)]);
  const page = (session) => session.withKept(/^https:\/\/provider\.example\//, 'https://provider.example/', (p) => p);
  try {
    assert.deepEqual(await Promise.all([page(a), page(b)]), [tab, tab]);
    await a.close();
    await b.close();
    const later = await browser.openSession(opts);
    assert.equal(await page(later), tab);
    await later.close();
    assert.equal(created, 1);
  } finally { await browser.releaseAll(); }
});

test('remote control of her page from the phone: frame, tap at a fraction, text, only known keys', async () => {
  const calls = [];
  const page = {
    async evaluate() { return { w: 1000, h: 800, title: 'Check' }; },
    async screenshot() { return Buffer.from([1, 2, 3]); },
    mouse: { async click(x, y) { calls.push(['click', x, y]); }, async wheel(o) { calls.push(['wheel', o.deltaY]); } },
    keyboard: { async type(t) { calls.push(['type', t]); }, async press(k) { calls.push(['key', k]); } },
  };
  const f = await W.remote('main', 'frame', {}, { page });
  assert.equal(f.ok, true); assert.equal(f.width, 1000); assert.equal(f.jpeg.length, 3);
  assert.equal((await W.remote('main', 'tap', { x: 0.5, y: 0.25 }, { page })).ok, true);
  assert.equal((await W.remote('main', 'tap', { x: 9, y: -1 }, { page })).ok, true); // clamped into the page
  await W.remote('main', 'type', { text: 'abc' }, { page });
  assert.equal((await W.remote('main', 'key', { key: 'rm -rf' }, { page })).ok, false);
  await W.remote('main', 'key', { key: 'Enter' }, { page });
  assert.deepEqual(calls, [['click', 500, 200], ['click', 1000, 0], ['type', 'abc'], ['key', 'Enter']]);
});
