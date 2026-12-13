'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter, once } = require('node:events');
const { PassThrough } = require('node:stream');
const link = require('../src/main/altai-link');
const { PhoneBridge } = require('../src/main/phone');

function fakeSpawn(calls) {
  return (exe, args) => {
    const c = new EventEmitter();
    c.pid = 4242 + calls.length;
    c.stdout = new PassThrough();
    c.stderr = new PassThrough();
    c.kill = () => { c.killed = true; setImmediate(() => c.emit('exit', 0)); };
    calls.push({ exe, args, child: c });
    return c;
  };
}

test('prepare makes the phone key pair once and writes its public half as clients/phone.auth', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'altai-link-'));
  const first = link.prepare({ root });
  assert.match(first.keys.privateKey, /^[A-Z2-7]{52}$/);
  assert.equal(fs.readFileSync(path.join(root, 'clients', 'phone.auth'), 'utf8'), `descriptor:x25519:${first.keys.publicKey}\n`);
  assert.deepEqual(link.prepare({ root }).keys, first.keys);
  assert.equal(link.pairing({ root }), null, 'no pairing before the service has an address');
});

test('start runs altai-link serve to the bridge port, records the onion, hands the phone its key, and stops', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'altai-link-run-'));
  const exe = path.join(root, 'altai-link.exe');
  fs.writeFileSync(exe, 'stub');
  const calls = [];
  const logs = [];
  const r = link.start({ exe, root, port: 8770, spawn: fakeSpawn(calls), kill: () => {}, log: (l) => logs.push(l) });
  assert.deepEqual(r, { ok: true, started: true });
  assert.equal(link.start({ exe, root, spawn: fakeSpawn(calls) }).started, false, 'one child at a time');
  assert.equal(calls.length, 1, 'Tor only without a saved LAN pair');
  const { args, child } = calls[0];
  assert.deepEqual(args.slice(0, 1), ['serve']);
  assert.equal(args[args.indexOf('--forward') + 1], '127.0.0.1:8770');
  assert.equal(args[args.indexOf('--clients') + 1], path.join(root, 'clients'));

  child.stdout.write('{"event":"bootstrapped"}\n{"event":"ready","onion":"abcd.onion","version":"0.1.0"}\n');
  await new Promise((res) => setImmediate(res));
  assert.equal(link.status({ root }).state, 'ready');
  assert.equal(link.status({ root }).onion, 'abcd.onion');
  const pair = link.pairing({ root });
  assert.equal(pair.onion, 'abcd.onion');
  assert.equal(pair.clientKey, link.prepare({ root }).keys.privateKey);
  assert.ok(!JSON.stringify(link.status({ root })).includes(pair.clientKey), 'status never shows the key');
  assert.ok(!logs.join('\n').includes(pair.clientKey), 'logs never show the key');

  link.stop();
  await once(child, 'exit');
  assert.equal(link.status().state, 'stopped');
  assert.equal(link.status().running, false);
});

test('paired QUIC starts once before Tor is ready and stops with Desktop', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'altai-reverse-'));
  const dir = path.join(root, 'reverse');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'lan-pair.json'), 'stub');
  const calls = [];
  const options = { exe: process.execPath, root, lan: { exe: 'lan.exe', dir }, port: 8912, spawn: fakeSpawn(calls) };
  link.start(options);
  link.start(options);
  assert.deepEqual(calls.map(c => c.args[0]), ['lan-reverse-forward', 'serve']);
  assert.equal(calls[0].exe, 'lan.exe');
  assert.deepEqual(calls[0].args.slice(1), ['--state', dir, '--forward', '127.0.0.1:8912']);
  link.stop();
  await once(calls[1].child, 'exit');
  assert.ok(calls.every(c => c.child.killed));
});

test('start refuses without the binary', () => {
  const r = link.start({ exe: path.join(os.tmpdir(), 'nope', 'altai-link.exe'), root: os.tmpdir() });
  assert.equal(r.ok, false);
  assert.match(r.error, /altai-link\.exe/);
});

test('bridge: /link/pair needs the token, says 503 until the link is up, then gives address and key', async () => {
  let pair = null;
  const bridge = new PhoneBridge({ token: () => 'k', linkPairing: () => pair });
  const port = await bridge.start(0, '127.0.0.1');
  const get = (p, token = 'k') => fetch(`http://127.0.0.1:${port}${p}`, { headers: { 'x-capri-token': token } });
  try {
    assert.equal((await get('/link/pair', 'wrong')).status, 401);
    assert.equal((await get('/link/pair')).status, 503);
    pair = { onion: 'abcd.onion', clientKey: 'KEY' };
    assert.deepEqual(await (await get('/link/pair')).json(), pair);
    assert.equal((await (await get('/ping')).json()).altaiLink, true);
  } finally {
    await bridge.stop();
  }
});
