'use strict';

// The photo/video pilot contract on fixtures (no GPU): a real 5 s / 16 fps clip made by ffmpeg, a PNG frame.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { checkPilot } = require('../scripts/control-checks/media-check');

const hasFfmpeg = spawnSync('ffmpeg', ['-version'], { windowsHide: true }).status === 0;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'media-'));
const png = path.join(dir, 'frame.png');
const other = path.join(dir, 'other.png');
const clip5 = path.join(dir, 'clip5.webm');
const clip3 = path.join(dir, 'clip3.webm');
const ff = (args) => spawnSync('ffmpeg', ['-y', '-v', 'error', ...args], { windowsHide: true });

const rec = (over = {}) => ({
  comfy: { output: png, workflow: 'noobai+lora v1', lora: 'gemini_brigade_v2', loraStrength: 0.9, seed: 1, width: 512, height: 512, steps: 20, ms: 14000, peakMB: 5200, ...over.comfy },
  wan: { input: png, output: clip5, ms: 38000, peakMB: 7400, ...over.wan },
});

test('setup fixtures', { skip: !hasFfmpeg && 'no ffmpeg' }, () => {
  ff(['-f', 'lavfi', '-i', 'color=c=blue:s=64x64', '-frames:v', '1', png]);
  ff(['-f', 'lavfi', '-i', 'color=c=red:s=64x64', '-frames:v', '1', other]);
  ff(['-f', 'lavfi', '-i', 'testsrc=size=96x64:rate=16', '-frames:v', '80', '-c:v', 'libvpx-vp9', clip5]);
  ff(['-f', 'lavfi', '-i', 'testsrc=size=96x64:rate=16', '-frames:v', '48', '-c:v', 'libvpx-vp9', clip3]);
  assert.ok(fs.existsSync(clip5) && fs.existsSync(png));
});

test('the agreed pilot passes: the same frame into Wan, a 5 s 16 fps clip, everything written down', { skip: !hasFfmpeg && 'no ffmpeg' }, () => {
  const r = checkPilot(rec());
  assert.equal(r.ok, true, r.problems.join('; '));
  assert.equal(Math.round(r.clip.fps), 16);
});

test('Wan given another file, a 3 s clip, a missing seed: each named', { skip: !hasFfmpeg && 'no ffmpeg' }, () => {
  const r = checkPilot(rec({ comfy: { seed: null }, wan: { input: other, output: clip3 } }));
  assert.equal(r.ok, false);
  assert.ok(r.problems.includes('Wan получил не тот кадр, что сохранил ComfyUI'));
  assert.ok(r.problems.some((p) => /длительность 3\.00 с/.test(p)));
  assert.ok(r.problems.includes('не записано для фото: seed'));
});

test('no frame, no clip: the pilot fails before any probe', () => {
  const r = checkPilot({ comfy: { output: path.join(dir, 'none.png') }, wan: { output: path.join(dir, 'none.webm') } });
  assert.ok(r.problems.includes('ComfyUI не сохранил кадр'));
  assert.ok(r.problems.includes('клипа нет'));
});
