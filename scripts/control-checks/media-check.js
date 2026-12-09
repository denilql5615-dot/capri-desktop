#!/usr/bin/env node
'use strict';

// Control blocks 10-11 (photo, video), 2026-12-09: the pilot contract on one frame before any series.
// A pilot record (JSON, written by the runner) is checked here, no GPU needed:
//   comfy: { output (path of the saved PNG), workflow, lora, loraStrength, seed, width, height, steps, ms, peakMB }
//   wan:   { input (path of the image Wan was given), output (path of the clip), ms, peakMB }
// Passes when the frame exists and is a PNG, Wan took exactly that file (same SHA-256), the clip opens and is
// the agreed length (Danyal 2026-12-09: 5 s = 81 frames at 16 fps; the old plan's "10 s" is superseded),
// and every parameter that makes the run repeatable was written down.
//   node scripts/control-checks/media-check.js <pilot.json>
const fs = require('node:fs');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const CLIP = { seconds: 5, tolerance: 0.1, fps: 16, frames: [80, 81] };
const NEED_COMFY = ['workflow', 'lora', 'loraStrength', 'seed', 'width', 'height', 'steps', 'ms', 'peakMB'];
const NEED_WAN = ['ms', 'peakMB'];

const sha = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');

function probe(file, run = (args) => spawnSync('ffprobe', args, { encoding: 'utf8', windowsHide: true })) {
  const r = run(['-v', 'error', '-select_streams', 'v:0', '-count_frames', '-show_entries', 'stream=codec_name,r_frame_rate,nb_read_frames:format=duration', '-of', 'json', file]);
  if (r.status !== 0) return null;
  try {
    const j = JSON.parse(r.stdout);
    const s = j.streams?.[0] || {};
    const [n, d] = String(s.r_frame_rate || '0/1').split('/').map(Number);
    return { codec: s.codec_name, fps: d ? n / d : 0, frames: Number(s.nb_read_frames || 0), seconds: Number(j.format?.duration || 0) };
  } catch { return null; }
}

function checkPilot(rec, { probeImpl = probe } = {}) {
  const problems = [];
  const c = rec?.comfy || {}; const w = rec?.wan || {};
  if (!c.output || !fs.existsSync(c.output)) problems.push('ComfyUI не сохранил кадр');
  else if (fs.readFileSync(c.output).subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') problems.push('кадр ComfyUI — не PNG');
  for (const k of NEED_COMFY) if (c[k] == null || c[k] === '') problems.push(`не записано для фото: ${k}`);
  if (!w.input || !fs.existsSync(w.input)) problems.push('нет файла, который получил Wan');
  else if (c.output && fs.existsSync(c.output) && sha(w.input) !== sha(c.output)) problems.push('Wan получил не тот кадр, что сохранил ComfyUI');
  for (const k of NEED_WAN) if (w[k] == null || w[k] === '') problems.push(`не записано для видео: ${k}`);
  let clip = null;
  if (!w.output || !fs.existsSync(w.output)) problems.push('клипа нет');
  else {
    clip = probeImpl(w.output);
    if (!clip) problems.push('клип не открывается (ffprobe)');
    else {
      if (Math.abs(clip.seconds - CLIP.seconds) > CLIP.tolerance) problems.push(`длительность ${clip.seconds.toFixed(2)} с, нужно ${CLIP.seconds} ± ${CLIP.tolerance}`);
      if (Math.round(clip.fps) !== CLIP.fps) problems.push(`fps ${clip.fps}, нужно ${CLIP.fps}`);
      if (clip.frames < CLIP.frames[0] || clip.frames > CLIP.frames[1]) problems.push(`кадров ${clip.frames}, нужно ${CLIP.frames.join('–')}`);
    }
  }
  return { ok: problems.length === 0, problems, clip };
}

if (require.main === module) {
  const rec = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
  const r = checkPilot(rec);
  console.log(JSON.stringify(r, null, 2));
  process.exitCode = r.ok ? 0 : 1;
}

module.exports = { checkPilot, probe, CLIP };
