'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { RingQueue } = require('../src/main/phone-ring');

function clock(start = 1_000_000) {
  let t = start;
  return { now: () => t, add: (ms) => { t += ms; } };
}

test('a ring reaches a waiting phone at once', async () => {
  const q = new RingQueue();
  const waiting = q.wait(5_000);
  const r = q.create({ from: 'claude', text: 'Сборка готова' });
  assert.equal(r.ok, true);
  const got = await waiting;
  assert.equal(got.id, r.id);
  assert.equal(got.caller, 'Claude');
  assert.equal(got.state, 'ringing');
  q.hangUp(r.id);
});

test('wait returns null on timeout when nothing rings', async () => {
  const q = new RingQueue();
  // The production waiter is unref'ed; keep the test process alive until it resolves.
  const [result] = await Promise.all([q.wait(30), require('node:timers/promises').setTimeout(45)]);
  assert.equal(result, null);
});

test('only one ring at a time; decline frees the line', () => {
  const q = new RingQueue();
  const a = q.create({ from: 'codex', text: 'один' });
  const b = q.create({ from: 'claude', text: 'два' });
  assert.equal(b.ok, false);
  assert.equal(b.busy, true);
  assert.equal(q.answer(a.id, false).state, 'declined');
  assert.equal(q.create({ text: 'три' }).ok, true);
  q.hangUp(q.pending().id);
});

test('unanswered ring becomes missed after its ttl', () => {
  const c = clock();
  const q = new RingQueue({ now: c.now });
  const r = q.create({ text: 'алло', ttlMs: 10_000 });
  c.add(10_001);
  assert.equal(q.pending(), null);
  assert.equal(q.status(r.id).state, 'missed');
  assert.equal(q.answer(r.id, true).ok, false);
});

test('accepted ring links a call and ends on hang up', () => {
  const q = new RingQueue();
  const r = q.create({ from: 'unknown-agent', text: 'есть новость' });
  assert.equal(r.from, 'altair');
  assert.equal(q.answer(r.id, true).state, 'accepted');
  assert.equal(q.pending(), null, 'accepted ring is not offered to the phone again');
  assert.equal(q.linkCall(r.id, 'call-abc').callId, 'call-abc');
  assert.equal(q.create({ text: 'ещё' }).ok, false, 'line busy during the call');
  assert.equal(q.hangUp(r.id).state, 'ended');
  assert.equal(q.create({ text: 'ещё' }).ok, true);
});

test('empty text is refused', () => {
  assert.equal(new RingQueue().create({ text: '   ' }).ok, false);
});

test('hook port: POST /ring, status, cancel', async () => {
  const { createBridge } = require('../src/main/bridge');
  const server = createBridge({ port: 0, onEvent: () => {} });
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const r = await fetch(`${base}/ring`, { method: 'POST', body: JSON.stringify({ from: 'claude', text: 'тест' }) }).then((x) => x.json());
    assert.equal(r.ok, true);
    const s = await fetch(`${base}/ring/status?id=${r.id}`).then((x) => x.json());
    assert.equal(s.state, 'ringing');
    const busy = await fetch(`${base}/ring`, { method: 'POST', body: JSON.stringify({ text: 'ещё' }) });
    assert.equal(busy.status, 409);
    const c = await fetch(`${base}/ring/cancel`, { method: 'POST', body: JSON.stringify({ id: r.id }) }).then((x) => x.json());
    assert.equal(c.state, 'cancelled');
    const web = await fetch(`${base}/ring`, { method: 'POST', headers: { origin: 'https://evil.example' }, body: '{}' });
    assert.equal(web.status, 403, 'web pages cannot ring');
  } finally {
    server.close();
  }
});
