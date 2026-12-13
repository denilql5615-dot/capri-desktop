'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter, once } = require('node:events');
const { PassThrough } = require('node:stream');
const lan = require('../src/main/altai-lan');

test('LAN invitations keep access in the pipe and match the native acknowledgement', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'altai-lan-'));
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new PassThrough();
  child.kill = () => setImmediate(() => child.emit('close', 0));

  const log = [];
  let args;
  const spawn = (_exe, command) => {
    args = command;
    return child;
  };
  lan.start({ exe: process.execPath, stateDir, port: 8770, spawn, log: (line) => log.push(line) });
  const close = once(child, 'close');
  try {
    assert.equal(lan.ready(), false);
    await assert.rejects(lan.saveInvitation('invite.json', {}), /ещё не готов/);
    child.stdout.write('{"event":"ready","transport":"quic"}\n');
    assert.equal(lan.ready(), true);

    const data = once(child.stdin, 'data');
    const access = { token: 'test-bridge-secret', tor: null };
    const creating = lan.saveInvitation(path.join(stateDir, 'invite.json'), access);
    const [chunk] = await data;
    const request = JSON.parse(chunk.toString());
    assert.deepEqual(request.access, access);
    assert.ok(!args.join(' ').includes(access.token));
    assert.ok(!log.join(' ').includes(access.token));
    await assert.rejects(lan.saveInvitation('second.json', access), /уже создаётся/);

    child.stdout.write(JSON.stringify({ event: 'invite', id: request.id, ok: true }) + '\n');
    await creating;

    const qrData = once(child.stdin, 'data');
    const showing = lan.invitationSvg(access);
    const [qrChunk] = await qrData;
    const qrRequest = JSON.parse(qrChunk.toString());
    assert.equal(qrRequest.file, null);
    const qr = { version: 2, targets: ['192.168.1.2:8773'], ca: 'test-ca', token: 'one-use' };
    child.stdout.write(JSON.stringify({ event: 'invite', id: qrRequest.id, ok: true, qr }) + '\n');
    assert.match(await showing, /^<svg/);
    assert.ok(!log.join(' ').includes(qr.token));
  } finally {
    lan.stop();
    await close;
  }
  assert.equal(lan.ready(), false);
});
