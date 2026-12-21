'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createCallEmotionObserver, normalizeCallEmotion } = require('../src/main/ears/call-emotion');
const speech = Float32Array.from({ length: 24000 }, () => 0.01);
const base = () => ({ isCalibrated: () => true, isReady: () => true, warm: () => {}, infer: () => ({ clear: true, key: 'happy', score: 0.824 }) });

test('only calibrated signals on existing speech, and uncertain is not neutral', async () => {
  let calls = 0;
  const observe = createCallEmotionObserver({ ...base(), infer: () => { calls++; return { clear: false, key: 'neutral', score: 1 }; } });
  assert.deepEqual(await observe(speech), { status: 'no_speech' });
  assert.deepEqual(await observe(speech.subarray(0, 100), { hasSpeech: true }), { status: 'too_short' });
  assert.deepEqual(await observe(new Float32Array(129000), { hasSpeech: true }), { status: 'too_long' });
  assert.equal(calls, 0);
  assert.deepEqual(await observe(speech, { hasSpeech: true }), { status: 'uncertain' });
  assert.deepEqual(await createCallEmotionObserver({ ...base(), isCalibrated: () => false })(speech, { hasSpeech: true }), { status: 'unavailable' });
  assert.deepEqual(await createCallEmotionObserver(base())(speech, { hasSpeech: true }), { status: 'estimated', label: 'happy', score: 0.82 });
  assert.deepEqual(normalizeCallEmotion({ status: 'estimated', label: 'neutral', score: 1 }), { status: 'uncertain' });
});

test('cold model warms nonblocking; timeout does not allow parallel queues or alter the transcript', async () => {
  let ready = false;
  let warm = 0;
  let release;
  let calls = 0;
  const observe = createCallEmotionObserver({
    ...base(), isReady: () => ready, warm: () => { warm++; }, maxWaitMs: 15,
    infer: () => { calls++; return new Promise((r) => { release = r; }); },
  });
  const opt = { hasSpeech: true };
  assert.deepEqual(await observe(speech, opt), { status: 'warming' });
  assert.equal(warm, 1);
  ready = true;
  assert.deepEqual(await observe(speech, opt), { status: 'timeout' });
  assert.deepEqual(await observe(speech, opt), { status: 'busy' });
  assert.equal(calls, 1);
  release(null);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(await observe(speech, opt), { status: 'timeout' });
  assert.equal(calls, 2);
  release(null);
});
