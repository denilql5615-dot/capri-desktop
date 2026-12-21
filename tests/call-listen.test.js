'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { PhoneBridge } = require('../src/main/phone');
const { ringQueue } = require('../src/main/phone-ring');

function phrase() {
  const b = Buffer.alloc(46);
  b.write('RIFF', 0); b.writeUInt32LE(38, 4);
  b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(16000, 24);
  b.writeUInt32LE(32000, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34);
  b.write('data', 36); b.writeUInt32LE(2, 40);
  return b;
}

test('incoming-call audio uses only local GigaAM and only for the paired active call', async (t) => {
  const originalFetch = globalThis.fetch;
  let forwarded = 0;
  let earsHealthy = true;
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    assert.equal(url, 'http://127.0.0.1:8766/v1/audio/transcriptions');
    assert.equal(opts.redirect, 'error');
    assert.equal(opts.body.get('mode'), 'wake');
    assert.deepEqual(Buffer.from(await opts.body.get('file').arrayBuffer()), phrase());
    forwarded++;
    return Response.json({ text: 'тестовая фраза' }, { status: earsHealthy ? 200 : 503 });
  });
  const bridge = new PhoneBridge({ token: () => 'local-fixture' });
  const port = await bridge.start(0, '127.0.0.1');
  const base = 'http://127.0.0.1:' + port;
  const post = (route, body, token = 'local-fixture') => originalFetch(base + route, {
    method: 'POST', headers: { 'x-capri-token': token }, body: JSON.stringify(body),
  });
  const ring = ringQueue.create({ text: 'fixture only' });
  try {
    assert.equal(ring.ok, true);
    assert.equal((await post('/ring/answer', { id: ring.id, accept: true })).status, 200);
    const started = await (await post('/call/start', { ringId: ring.id })).json();
    assert.ok(started.callId);
    assert.equal((await post('/call/start', { ringId: ring.id })).status, 409);
    const body = { ringId: ring.id, callId: started.callId, wav: phrase().toString('base64') };
    assert.equal((await post('/call/listen', body, 'other')).status, 401);
    assert.equal((await post('/call/listen', { ...body, ringId: 'other' })).status, 409);
    assert.equal((await post('/call/listen', { ...body, wav: 'AAAA' })).status, 400);
    assert.equal(forwarded, 0);
    assert.deepEqual(await (await post('/call/listen', body)).json(), { ok: true, text: 'тестовая фраза' });
    earsHealthy = false;
    assert.equal((await post('/call/listen', body)).status, 503);
    assert.equal(forwarded, 2);
    await post('/call/controls', { callId: started.callId, micMuted: true });
    assert.equal((await post('/call/listen', body)).status, 409);
    await post('/ring/hangup', { id: ring.id });
    assert.equal((await post('/call/listen', body)).status, 409);
    assert.equal(forwarded, 2);
  } finally {
    ringQueue.hangUp(ring.id);
    bridge.stop();
  }
});

test('opt-in ears append bounded diagnostics without changing GigaAM, storing identity, or forwarding text to a model', async (t) => {
  const localFetch = globalThis.fetch;
  let receivedScope, released;
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    const target = new URL(url);
    assert.equal(target.origin, 'http://127.0.0.1:8766');
    if (target.pathname === '/v1/call-ears/release') {
      released = target.searchParams.get('scope');
      return Response.json({ ok: true });
    }
    assert.equal(target.pathname, '/v1/audio/transcriptions');
    assert.equal(opts.body.get('mode'), 'wake');
    assert.equal(opts.body.get('call_ears'), 'emotion,ced,cam');
    receivedScope = opts.body.get('call_scope');
    return Response.json({ text: 'fixture words', callEars: {
      emotion: { status: 'estimated', score: 0.811, label: 'happy', raw: ['private'] },
      ced: { status: 'ok', events: [{ label: 'лай', confidence: 0.66 }, { label: 'noise', confidence: 2 }] },
      cam: { speaker: 'speaker-1', embedding: [7, 9], name: 'unsupported' },
      other: { raw: 'unsupported' },
    } });
  });
  const bridge = new PhoneBridge({ token: () => 'local-fixture', callEars: 'emotion,ced,cam,whisper' });
  const port = await bridge.start(0, '127.0.0.1');
  const post = (route, body) => localFetch('http://127.0.0.1:' + port + route, {
    method: 'POST', headers: { 'x-capri-token': 'local-fixture' }, body: JSON.stringify(body),
  });
  const ring = ringQueue.create({ text: 'fixture only' });
  try {
    assert.equal((await post('/ring/answer', { id: ring.id, accept: true })).status, 200);
    const started = await (await post('/call/start', { ringId: ring.id, ephemeral: true })).json();
    const res = await post('/call/listen', { ringId: ring.id, callId: started.callId, wav: phrase().toString('base64') });
    assert.equal(receivedScope, started.callId);
    assert.deepEqual(await res.json(), { ok: true, text: 'fixture words', callEars: {
      emotion: { status: 'estimated', label: 'happy', score: 0.81 },
      ced: { status: 'ok', events: [{ label: 'лай', confidence: 0.66 }] },
      cam: { status: 'ok', speaker: 'speaker-1' },
    } });
    await post('/call/end', { ringId: ring.id, callId: started.callId });
    assert.equal(released, started.callId);
  } finally { ringQueue.hangUp(ring.id); bridge.stop(); }
});

test('binary WAV is advertised only for a linked ring, preserves diagnostics, and scopes uploads before body read', async (t) => {
  const localFetch = globalThis.fetch;
  let forwarded = 0;
  let expectedScope;
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    assert.equal(url, 'http://127.0.0.1:8766/v1/audio/transcriptions');
    assert.equal(opts.redirect, 'error');
    assert.ok(opts.signal instanceof AbortSignal);
    assert.equal(opts.body.get('mode'), 'wake');
    assert.equal(opts.body.get('call_ears'), 'ced');
    assert.equal(opts.body.get('call_scope'), expectedScope);
    assert.deepEqual(Buffer.from(await opts.body.get('file').arrayBuffer()), phrase());
    forwarded++;
    return Response.json({ text: 'fixture words', callEars: { ced: { status: 'ok', events: [] } } });
  });
  const bridge = new PhoneBridge({ token: () => 'binary-fixture', callEars: 'ced' });
  const port = await bridge.start(0, '127.0.0.1');
  const base = 'http://127.0.0.1:' + port;
  const post = (route, body) => localFetch(base + route, {
    method: 'POST', headers: { 'x-capri-token': 'binary-fixture' }, body: JSON.stringify(body),
  });
  const ring = ringQueue.create({ text: 'fixture ring' });
  function upload(headers, body) {
    return localFetch(base + '/call/listen', { method: 'POST', headers, body });
  }
  // With no body sent whatsoever, the bridge must reject bad IDs from headers.
  function headersOnly(headers) {
    return new Promise((resolve, reject) => {
      const req = http.request(base + '/call/listen', {
        method: 'POST', headers: { ...headers, 'Transfer-Encoding': 'chunked' },
      });
      req.setTimeout(3000, () => req.destroy(new Error('request read body before checking its scope')));
      req.once('error', reject);
      req.once('response', (res) => { res.resume(); req.end(); resolve(res.statusCode); });
      req.flushHeaders();
    });
  }
  try {
    assert.equal((await (await post('/call/start', {})).json()).callListenWav, undefined);
    assert.equal((await post('/ring/answer', { id: ring.id, accept: true })).status, 200);
    const started = await (await post('/call/start', { ringId: ring.id })).json();
    assert.equal(started.callListenWav, true);
    assert.ok(started.callId);
    expectedScope = started.callId;
    const h = {
      'content-type': 'audio/wav', 'x-capri-token': 'binary-fixture',
      'x-capri-call-id': started.callId, 'x-capri-ring-id': ring.id,
    };
    assert.equal(await headersOnly({ ...h, 'x-capri-token': 'wrong' }), 401);
    assert.equal(await headersOnly({ ...h, 'x-capri-call-id': 'wrong' }), 409);
    assert.equal(await headersOnly({ ...h, 'x-capri-ring-id': 'wrong' }), 409);
    const tooBig = Buffer.alloc(800045);
    assert.equal((await upload(h, tooBig)).status, 413);
    const chunked = await localFetch(base + '/call/listen', {
      method: 'POST', headers: h, duplex: 'half',
      body: new ReadableStream({ start(c) { c.enqueue(tooBig.subarray(0, 400000)); c.enqueue(tooBig.subarray(400000)); c.close(); } }),
    });
    assert.equal(chunked.status, 413);
    assert.equal((await upload(h, Buffer.alloc(46))).status, 400);
    const invalidMagic = phrase(); invalidMagic[0] |= 128;
    assert.equal((await upload(h, invalidMagic)).status, 400);
    assert.equal(forwarded, 0);
    const res = await upload(h, phrase());
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, text: 'fixture words', callEars: { ced: { status: 'ok', events: [] } } });
    assert.equal(forwarded, 1);
    await post('/call/controls', { callId: started.callId, micMuted: true });
    assert.equal(await headersOnly(h), 409);
    await post('/ring/hangup', { id: ring.id });
    assert.equal(await headersOnly(h), 409);
    assert.equal(forwarded, 1);
  } finally {
    ringQueue.hangUp(ring.id);
    bridge.stop();
  }
});
