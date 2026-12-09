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
