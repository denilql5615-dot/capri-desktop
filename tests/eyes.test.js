'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const eyes = require('../src/main/eyes');
const earsPipeline = require('../src/main/ears/pipeline');
const { Brains, FAST, FAST_FALLBACK, MAIN, MAIN_FALLBACK } = require('../src/main/brains');

test('eyes.resolveFiles reads model + mmproj blobs from Ollama manifest', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'capri-eyes-'));
  try {
    const blobs = path.join(tmp, 'blobs');
    fs.mkdirSync(blobs, { recursive: true });
    const mPath = path.join(blobs, 'sha256-aaa');
    const pPath = path.join(blobs, 'sha256-bbb');
    fs.writeFileSync(mPath, 'm');
    fs.writeFileSync(pPath, 'p');
    const manifest = path.join(tmp, 'Q8_0');
    fs.writeFileSync(manifest, JSON.stringify({
      layers: [
        { mediaType: 'application/vnd.ollama.image.model', digest: 'sha256:aaa' },
        { mediaType: 'application/vnd.ollama.image.projector', digest: 'sha256:bbb' },
      ],
    }));
    const files = eyes.resolveFiles({
      eyesServer: mPath,
      eyesCwd: tmp,
      eyesManifest: manifest,
      eyesBlobsDir: blobs,
    });
    assert.equal(files.model, mPath);
    assert.equal(files.mmproj, pPath);
    assert.equal(eyes.available({ eyesServer: mPath, eyesCwd: tmp, eyesManifest: manifest, eyesBlobsDir: blobs }), true);
    assert.equal(eyes.available({ eyesEnabled: false, eyesServer: mPath, eyesCwd: tmp, eyesManifest: manifest, eyesBlobsDir: blobs }), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('eyes.toDataUrl detects png/webp/jpeg base64 signatures and unwraps call frame objects', () => {
  assert.match(eyes.toDataUrl('iVBORw0KGgo='), /^data:image\/png;base64,/);
  assert.match(eyes.toDataUrl('UklGRg=='), /^data:image\/webp;base64,/);
  assert.match(eyes.toDataUrl('/9j/4AAQ'), /^data:image\/jpeg;base64,/);
  assert.equal(eyes.toDataUrl('data:image/png;base64,abc'), 'data:image/png;base64,abc');
  assert.equal(eyes.toDataUrl({ dataBase64: '/9j/4AAQ\n', mime: 'image/jpeg' }), 'data:image/jpeg;base64,/9j/4AAQ');
  assert.equal(eyes.toDataUrl({ data: 'iVBORw0KGgo=', mime: 'image/png' }), 'data:image/png;base64,iVBORw0KGgo=');
});

test('eyes.sleepForHeavyBrain is a safe no-op when eyes are not running', async () => {
  assert.equal(await eyes.sleepForHeavyBrain('test', 0), false);
});

test('ears analyzeVoiceTimbre distinguishes low male vs high female sine tones and injects timbre into describe()', () => {
  const sr = earsPipeline.SR;
  const makeTone = (hz, sec = 2) => {
    const arr = new Float32Array(sr * sec);
    for (let i = 0; i < arr.length; i++) arr[i] = 0.25 * Math.sin((2 * Math.PI * hz * i) / sr);
    return arr;
  };
  const male = earsPipeline.analyzeVoiceTimbre(makeTone(115, 2), { duration: 2, speechSec: 1.8 });
  assert.ok(male);
  assert.ok(Math.abs(male.f0MedianHz - 115) < 5);
  assert.equal(male.register, 'низкий (мужской)');

  const female = earsPipeline.analyzeVoiceTimbre(makeTone(220, 12), { duration: 12, speechSec: 11.5 });
  assert.ok(female);
  assert.ok(Math.abs(female.f0MedianHz - 220) < 8);
  assert.equal(female.register, 'высокий (женский)');
  assert.match(female.delivery, /ровная плотная подача/);

  const out = earsPipeline.describe({
    duration: 12,
    segments: [{ start: 0.2, end: 11.7, text: 'тест', speaker: 'Голос 1', events: [] }],
    events: [],
    speakerTimbre: { 'Голос 1': female },
  });
  assert.equal(out.summary.speakers[0].timbre.register, 'высокий (женский)');
  assert.match(out.tagged, /высокий \(женский\), F0 ~(?:21\d|22\d) Гц/);
});

test('Brains.syncInstalled prefers :noproj tags and falls back to legacy tags; onBeforeHeavy fires before main', async () => {
  const events = [];
  const ollamaMock = {
    loadedModels: async () => [FAST],
    unload: async (m) => { events.push(`unload:${m}`); return true; },
    warm: async () => true,
  };
  const b = new Brains({
    ollama: ollamaMock,
    onBeforeHeavy: async (m) => { events.push(`sleepEyes:${m}`); },
  });
  b.syncInstalled([FAST_FALLBACK, MAIN_FALLBACK]);
  assert.equal(b.fast, FAST_FALLBACK);
  assert.equal(b.main, MAIN_FALLBACK);
  b.syncInstalled([FAST, MAIN, FAST_FALLBACK, MAIN_FALLBACK]);
  assert.equal(b.fast, FAST);
  assert.equal(b.main, MAIN);

  await b.use('main');
  assert.deepEqual(events, [`unload:${FAST}`, `sleepEyes:${MAIN}`]);
});
