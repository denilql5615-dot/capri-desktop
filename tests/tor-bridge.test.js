'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const bridge = require('../src/main/tor-bridge');

test('base32 matches RFC 4648 without padding', () => {
  assert.equal(bridge.base32(Buffer.from('foobar')), 'MZXW6YTBOI');
  assert.equal(bridge.base32(Buffer.alloc(32)).length, 52);
});

test('client keys are 52-char base32 x25519 keys', () => {
  const { publicKey, privateKey } = bridge.clientKeys();
  assert.match(publicKey, /^[A-Z2-7]{52}$/);
  assert.match(privateKey, /^[A-Z2-7]{52}$/);
  assert.notEqual(publicKey, privateKey);
});

test('the bridge Tor has no SOCKS port, one v3 service to the bridge port, and client auth that survives restarts', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'torbridge-'));
  const first = bridge.prepare({ root, port: 8770 });
  const conf = fs.readFileSync(first.conf, 'utf8');
  assert.match(conf, /^SocksPort 0$/m);
  assert.match(conf, /^HiddenServiceVersion 3$/m);
  assert.match(conf, /^HiddenServicePort 8770 127\.0\.0\.1:8770$/m);
  assert.doesNotMatch(conf, /SocksPort 9050|ControlPort/);
  const auth = fs.readFileSync(path.join(first.serviceDir, 'authorized_clients', 'phone.auth'), 'utf8');
  assert.equal(auth, `descriptor:x25519:${first.keys.publicKey}\n`);
  assert.deepEqual(bridge.prepare({ root }).keys, first.keys);
  assert.equal(bridge.phoneAuth('abc.onion', first.keys), `abc:descriptor:x25519:${first.keys.privateKey}\n`);
  assert.equal(bridge.hostname(first.serviceDir), null);
});

test('tor-bridge status and restart preserve keys while replacing stale pid/lock', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'torbridge-heal-'));
  const exe = path.join(root, 'fake-tor.exe');
  fs.writeFileSync(exe, 'stub');
  const first = bridge.prepare({ root, port: 8770 });
  fs.writeFileSync(path.join(first.serviceDir, 'hostname'), 'test123.onion\n');
  fs.writeFileSync(path.join(root, 'tor.pid'), '999999');
  fs.writeFileSync(path.join(root, 'data', 'lock'), 'stale');
  fs.writeFileSync(path.join(root, 'data', 'notice.log'), 'line1\nBootstrapped 100%\n');

  const stBefore = bridge.status({ root, tail: 5 });
  assert.equal(stBefore.running, false);
  assert.equal(stBefore.lockExists, true);
  assert.equal(stBefore.onion, 'test123.onion');
  assert.deepEqual(stBefore.noticeTail, ['line1', 'Bootstrapped 100%']);

  let killedPid = null;
  let spawnedArgs = null;
  const restarted = bridge.restart({
    exe,
    root,
    port: 8770,
    kill: (pid) => { killedPid = pid; },
    spawn: (_bin, args) => { spawnedArgs = args; return { pid: 42424, unref() {} }; },
  });
  assert.equal(restarted.ok, true);
  assert.equal(restarted.started, true);
  assert.equal(killedPid, 999999);
  assert.deepEqual(spawnedArgs, ['-f', path.join(root, 'torrc')]);
  assert.equal(fs.readFileSync(path.join(root, 'tor.pid'), 'utf8'), '42424');
  assert.deepEqual(restarted.keys, first.keys);
});
