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

test('a check she cannot pass: window shown, you are asked, she waits until it is gone, then hides', async () => {
  const { humanPass } = require('../src/main/browser');
  let n = 0; const shown = []; const asked = [];
  const anchor = {
    async goto() {}, async evaluate() { n++; return n < 3 ? { title: 'Just a moment...', text: 'Checking your browser' } : { title: 'Reddit', text: 'x'.repeat(500) }; },
  };
  const ok = await humanPass({ anchor, webview: 'main' }, 'https://www.reddit.com/r/x', async (r) => asked.push(r), 60000,
    { pollMs: 5, show: (w) => shown.push(`show:${w}`), hide: (w) => shown.push(`hide:${w}`) });
  assert.equal(ok, true);
  assert.deepEqual(shown, ['show:main', 'hide:main']);
  assert.equal(asked[0].open, true); assert.equal(asked[0].host, 'www.reddit.com');
  assert.equal(asked.at(-1).open, false); assert.equal(asked.at(-1).passed, true);
});

test('a check nobody passed in time: false, window hidden, the request withdrawn', async () => {
  const { humanPass } = require('../src/main/browser');
  const asked = []; const shown = [];
  const anchor = { async goto() {}, async evaluate() { return { title: 'Attention Required', text: 'captcha' }; } };
  const ok = await humanPass({ anchor, webview: 'main' }, 'https://x.example', async (r) => asked.push(r), 30, { pollMs: 5, show: () => shown.push('s'), hide: () => shown.push('h') });
  assert.equal(ok, false); assert.deepEqual(shown, ['s', 'h']); assert.equal(asked.at(-1).open, false);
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
