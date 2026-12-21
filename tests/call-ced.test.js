'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EVENT_RU, SR } = require('../src/main/ears/pipeline');
const { analyzeCallCed } = require('../src/main/ears/call-ced');

const phrase = (seconds, amp = 0.06) => new Float32Array(seconds * SR).fill(amp);

test('CED uses only two bounded 16 kHz windows from the supplied VAD phrase', () => {
  const pcm = phrase(18);
  const visits = [];
  const result = analyzeCallCed(pcm, {
    tagger: (samples, rate) => {
      visits.push([samples.length, samples.byteOffset, rate]);
      assert.equal(samples.buffer, pcm.buffer);
      return [];
    },
  });
  assert.deepEqual(visits, [[5 * SR, 0, SR], [5 * SR, 5 * SR * 4, SR]]);
  assert.deepEqual(result, { status: 'ok', events: [] });
});

test('CED keeps calibrated ordinary labels, deduplicates and caps results', () => {
  let index = 0;
  const result = analyzeCallCed(phrase(8), {
    sampleRate: SR,
    tagger: () => (index++ === 0 ? [
      { name: 'Speech', prob: 1 }, { name: 'Laughter', prob: 0.51 },
      { name: 'Cough', prob: 0.449 }, { name: 'Frog', prob: 0.99 },
      { name: 'outside, rural or natural', prob: 0.99 },
      { name: 'Beep <not a trusted label>', prob: 0.92 },
      { name: 'Gunshot', prob: 0.99 }, { name: 'Dog', prob: Infinity },
    ] : [
      { name: 'Laughter', prob: 0.86 }, { name: 'Cough', prob: 0.76 },
      { name: 'Rain', prob: 0.55 }, { name: 'Applause', prob: 0.5 },
      { name: 'Cat', prob: '0.95' }, { name: 'Music', prob: 1.01 },
    ]),
  });
  assert.deepEqual(result, { status: 'ok', events: [
    { label: EVENT_RU.laughter, confidence: 0.86 },
    { label: EVENT_RU.cough, confidence: 0.76 },
    { label: EVENT_RU.rain, confidence: 0.55 },
  ] });
});

test('CED skips quiet windows and rejects too short, wrong rate, and nonfinite PCM', () => {
  const never = () => { throw new Error('inference must not run'); };
  assert.deepEqual(analyzeCallCed(phrase(0.25), { tagger: never }), { status: 'insufficient_audio', events: [] });
  assert.deepEqual(analyzeCallCed(phrase(2, 0), { tagger: never }), { status: 'insufficient_audio', events: [] });
  assert.deepEqual(analyzeCallCed(phrase(2), { sampleRate: 44100, tagger: never }), { status: 'invalid_audio', events: [] });
  assert.deepEqual(analyzeCallCed(new Int16Array(SR), { tagger: never }), { status: 'invalid_audio', events: [] });
  const bad = phrase(1);
  bad[3] = NaN;
  assert.deepEqual(analyzeCallCed(bad, { tagger: never }), { status: 'invalid_audio', events: [] });
});

test('CED unavailable is not silence and does not expose a tagger exception', () => {
  const unavailable = { status: 'unavailable', events: [] };
  assert.deepEqual(analyzeCallCed(phrase(1)), unavailable);
  assert.deepEqual(analyzeCallCed(phrase(1), { tagger: () => { throw new Error('private engine path'); } }), unavailable);
  assert.deepEqual(analyzeCallCed(phrase(1), { tagger: () => ({}) }), unavailable);
  assert.deepEqual(analyzeCallCed(phrase(1), { tagger: async () => { throw new Error('async is unsupported'); } }), unavailable);
});

