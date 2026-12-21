'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createCallCam, isCallCamId, callCamClip } = require('../src/main/ears/call-cam');

const ONE = 'call-01234567-abc';
const TWO = 'call-23456789-def';
const THREE = 'call-43456789-aaa';

function clip(seconds = 2) {
  return Float32Array.from({ length: seconds * 16000 }, (_, i) => i % 2 ? 0.1 : -0.1);
}

test('shape, silence, DC offset, duration and clipping are bounded', () => {
  assert.equal(isCallCamId(ONE), true);
  assert.equal(isCallCamId(ONE + '\n'), false);
  assert.equal(isCallCamId('room-01234567-abc'), false);
  assert.equal(callCamClip([0.1, -0.1]), null);
  assert.equal(callCamClip(clip(0.9)), null);
  assert.equal(callCamClip(new Float32Array(32000)), null);
  assert.equal(callCamClip(new Float32Array(32000).fill(0.1)), null);
  const a = clip(7);
  assert.equal(callCamClip(a).length, 80000);
  a[1] = NaN;
  assert.equal(callCamClip(a), null);
  a[1] = 2;
  assert.equal(callCamClip(a), null);
});

test('labels are call-local strings, with no identity data exposed', () => {
  let embedding = new Float32Array([1, 0, 0]);
  const cam = createCallCam({ voiceprint: (speech) => {
    assert.equal(speech.length, 80000);
    return embedding;
  } });
  const a = clip(7);
  assert.equal(cam.label(ONE, a), 'speaker-1');
  embedding[0] = 0;
  embedding[1] = 1;
  assert.equal(cam.label(ONE, a), 'speaker-2');
  assert.equal(cam.label(TWO, a), 'speaker-1');
  embedding = new Float32Array([1, 0, 0]);
  assert.equal(cam.label(ONE, a), 'speaker-1');
  assert.equal(cam.label(TWO, a), 'speaker-2');
  cam.release(ONE);
  assert.equal(cam.label(ONE, a), 'speaker-1');
  assert.equal(cam.label(TWO, a), 'speaker-2');
  cam.clear();
  assert.equal(cam.label(TWO, a), 'speaker-1');
  cam.clear();
  assert.deepEqual(Object.keys(cam).sort(), ['clear', 'label', 'release']);
});

test('unstable, ambiguous, malformed and short unknown audio is absent', () => {
  let called = 0;
  let embedding = [1, 0, 0];
  const cam = createCallCam({ voiceprint: () => {
    called++;
    if (embedding instanceof Error) throw embedding;
    return embedding;
  } });
  assert.equal(cam.label('bad-id', clip()), null);
  assert.equal(cam.label(ONE, clip(0.75)), null);
  assert.equal(called, 0);
  assert.equal(cam.label(ONE, clip(1)), null);
  assert.equal(cam.label(ONE, clip()), 'speaker-1');
  assert.equal(cam.label(ONE, clip(1)), 'speaker-1');
  embedding = [0, 1, 0];
  assert.equal(cam.label(ONE, clip(1)), null);
  assert.equal(cam.label(ONE, clip()), 'speaker-2');
  embedding = [0.71, 0.70, 0];
  assert.equal(cam.label(ONE, clip()), null);
  embedding = [0.55, 0, Math.sqrt(1 - 0.55 ** 2)];
  assert.equal(cam.label(ONE, clip()), null);
  for (const invalid of [[0, 0, 0], [1, Infinity, 0], [1, 0], [1e99, 1, 1], Promise.resolve([1, 0, 0]), new Error('test')]) {
    embedding = invalid;
    assert.equal(cam.label(ONE, clip()), null);
  }
  cam.clear();
});

test('memory has per-call and per-speaker bounds, and inactivity resets labels', () => {
  let clock = 0;
  const e = (i) => Array.from({ length: 5 }, (_, j) => i === j ? 1 : 0);
  let embedding = e(0);
  const cam = createCallCam({ voiceprint: () => embedding, now: () => clock, ttlMs: 10000, maxCalls: 2 });
  for (let i = 0; i < 4; i++) {
    embedding = e(i);
    assert.equal(cam.label(ONE, clip()), 'speaker-' + (i + 1));
  }
  embedding = e(4);
  assert.equal(cam.label(ONE, clip()), null);
  assert.equal(cam.label(TWO, clip()), 'speaker-1');
  assert.equal(cam.label(THREE, clip()), 'speaker-1');
  assert.equal(cam.label(ONE, clip()), 'speaker-1');
  embedding = e(1);
  assert.equal(cam.label(ONE, clip()), 'speaker-2');
  clock += 10000;
  assert.equal(cam.label(ONE, clip()), 'speaker-1');
  cam.clear();
});
