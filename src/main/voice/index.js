'use strict';

// Her own voice: Qwen3-TTS 1.7B Base cloning the reference voice made for her (altair_ref.wav, a VoiceDesign take
// Danyal chose) and the 30 emotion presets. Since 2026-12-08 it runs on qwentts.cpp (voice/qwentts.js) on the Radeon
// 780M: 1.2x real time instead of 0.84x on llama-server (removed), references encoded once. One process on
// 127.0.0.1, started on the first line she says, stopped after a quiet spell, brought back after a crash (at most
// 3 times a minute). Replaces VoiceStudio (still selectable).

const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFile } = require('node:child_process');
const presets = require('./presets');
const qw = require('./qwentts');
const accent = require('./accent');

const DEFAULTS = {
  ttsRef: 'D:\\Capri\\models\\voice\\altair_ref.wav',
  ttsPresetsDir: presets.DEFAULTS.presetsDir,
  ttsReactionsDir: presets.DEFAULTS.reactionsDir,
  ttsSeed: 3, // the take Danyal liked best; a fixed seed keeps her delivery the same from line to line
  ttsPort: 8767,
  ttsIdleMin: 3,
  ...qw.DEFAULTS,
  ...accent.DEFAULTS,
};
const START_TIMEOUT_MS = 90000;
const FRAMES_PER_SEC = 12.5; // the 12 Hz codec
const MAX_FRAMES = 512;

let child = null;
let ready = null;
let last = { ok: false, error: 'не запускалась' };
let restarts = [];
let idleTimer = null;
let stopping = false;
let registered = new Set(); // voices the running qwentts server knows by name

const opt = (voice, k) => voice?.[k] ?? DEFAULTS[k];
const url = (voice) => `http://127.0.0.1:${opt(voice, 'ttsPort')}`;
/** Her voice's engine (one since 2026-12-08). */
const engine = () => 'qwentts';
const usesIgpu = () => true; // always the Radeon 780M, never the RTX

function missing(voice) {
  return [...qw.missing(voice), opt(voice, 'ttsRef')].filter((p) => !fs.existsSync(p));
}

async function healthy(voice) {
  try { const r = await fetch(`${url(voice)}/v1/models`, { signal: AbortSignal.timeout(1500) }); return r.ok; } catch { return false; }
}

/** Start her voice if it is not running; resolves true when it answers. */
function ensure(voice) {
  armIdle(voice);
  if (ready) return ready;
  const gone = missing(voice);
  if (gone.length) { last = { ok: false, error: `нет файлов голоса: ${gone.join(', ')}` }; return Promise.resolve(false); }
  stopping = false;
  registered = new Set();
  accent.start(voice); // the stress model loads (~5 s) while the engine does
  const serverBin = path.join(opt(voice, 'qwBin'), 'tts-server.exe');
  const args = qw.serverArgs(voice, opt(voice, 'ttsPort'));
  const proc = spawn(serverBin, args, { cwd: path.dirname(serverBin), env: qw.engineEnv(voice), windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
  child = proc;
  let tail = '';
  proc.stderr.on('data', (d) => { tail = (tail + d).slice(-2000); });
  ready = new Promise((resolve) => {
    const t0 = Date.now();
    const poll = async () => {
      if (child !== proc) return resolve(false);
      if (await healthy(voice)) {
        last = { ok: true, port: opt(voice, 'ttsPort'), device: `Radeon (${opt(voice, 'qwDevice')})`, loadMs: Date.now() - t0 };
        qw.trimWorkingSet(proc.pid);
        return resolve(true);
      }
      if (Date.now() - t0 > START_TIMEOUT_MS) { last = { ok: false, error: 'голос не поднялся за 90 с' }; return resolve(false); }
      setTimeout(poll, 400);
    };
    poll();
    proc.on('exit', (code) => {
      if (child === proc) { child = null; ready = null; }
      if (stopping) return resolve(false);
      last = { ok: false, error: `голос остановился (${code}) ${tail.replace(/\s+/g, ' ').slice(-300)}`.trim() };
      console.warn('[capri] voice:', last.error);
      const now = Date.now();
      restarts = restarts.filter((t) => now - t < 60000);
      if (restarts.length < 3) { restarts.push(now); setTimeout(() => ensure(voice), 2000); }
      resolve(false);
    });
  });
  return ready;
}

function armIdle(voice) {
  clearTimeout(idleTimer);
  const min = Number(opt(voice, 'ttsIdleMin'));
  if (min > 0) { idleTimer = setTimeout(() => stop(), min * 60000); idleTimer.unref?.(); }
}

function stop() {
  clearTimeout(idleTimer);
  stopping = true;
  accent.stop();
  if (child) { try { child.kill(); } catch {} }
  child = null; ready = null;
}

/** Extract PCM fmt + data slice from a standard RIFF/WAVE buffer (handles extra metadata chunks). */
function parseWavPcm(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 44) return null;
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') return null;
  let fmt = null;
  let data = null;
  let off = 12;
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    const bodyStart = off + 8;
    const bodyEnd = Math.min(buf.length, bodyStart + size);
    if (id === 'fmt ' && bodyEnd - bodyStart >= 16) {
      fmt = {
        audioFormat: buf.readUInt16LE(bodyStart),
        channels: buf.readUInt16LE(bodyStart + 2),
        sampleRate: buf.readUInt32LE(bodyStart + 4),
        bitsPerSample: buf.readUInt16LE(bodyStart + 14),
      };
    } else if (id === 'data') {
      data = buf.subarray(bodyStart, bodyEnd);
    }
    off = bodyStart + size + (size & 1);
  }
  if (!fmt || !data || fmt.audioFormat !== 1) return null;
  return { ...fmt, data };
}

/** Concatenate two PCM WAV buffers with a short silence gap; falls back to wavB if formats differ. */
function concatWav(wavA, wavB, { gapMs = 120 } = {}) {
  const a = parseWavPcm(wavA);
  const b = parseWavPcm(wavB);
  if (!a) return wavB;
  if (!b) return wavA;
  if (a.sampleRate !== b.sampleRate || a.channels !== b.channels || a.bitsPerSample !== b.bitsPerSample) {
    return wavB;
  }
  const blockAlign = (a.channels * a.bitsPerSample) / 8;
  let aData = a.data;
  // Match reaction clip loudness ~1.8 dB below main TTS speech + smooth cosine tail fade so splice is seamless
  if (a.bitsPerSample === 16 && a.channels === 1 && aData.length >= 4 && b.data.length >= 4) {
    const rmsOf = (buf) => {
      let sum = 0;
      const n = Math.floor(buf.length / 2);
      for (let i = 0; i < n; i++) {
        const s = buf.readInt16LE(i * 2) / 32768;
        sum += s * s;
      }
      return Math.sqrt(sum / Math.max(1, n));
    };
    const rmsA = rmsOf(aData);
    const rmsB = rmsOf(b.data);
    if (rmsA > 0.002 && rmsB > 0.002) {
      const gain = Math.max(0.25, Math.min(2.2, (rmsB * 0.81) / rmsA));
      const n = Math.floor(aData.length / 2);
      const fadeOut = Math.min(Math.floor(n / 3), Math.floor((a.sampleRate * 35) / 1000));
      const scaled = Buffer.alloc(aData.length);
      for (let i = 0; i < n; i++) {
        let s = aData.readInt16LE(i * 2) * gain;
        if (fadeOut > 1 && i >= n - fadeOut) {
          const t = (i - (n - fadeOut)) / (fadeOut - 1);
          s *= 0.5 * (1 + Math.cos(t * Math.PI));
        }
        scaled.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(s))), i * 2);
      }
      aData = scaled;
    }
  }
  const gapFrames = Math.max(0, Math.round((a.sampleRate * gapMs) / 1000));
  const gapBuf = Buffer.alloc(gapFrames * blockAlign);
  const dataSize = aData.length + gapBuf.length + b.data.length;
  const out = Buffer.alloc(44 + dataSize);
  out.write('RIFF', 0, 'ascii');
  out.writeUInt32LE(36 + dataSize, 4);
  out.write('WAVE', 8, 'ascii');
  out.write('fmt ', 12, 'ascii');
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20);
  out.writeUInt16LE(a.channels, 22);
  out.writeUInt32LE(a.sampleRate, 24);
  out.writeUInt32LE(a.sampleRate * blockAlign, 28);
  out.writeUInt16LE(blockAlign, 32);
  out.writeUInt16LE(a.bitsPerSample, 34);
  out.write('data', 36, 'ascii');
  out.writeUInt32LE(dataSize, 40);
  aData.copy(out, 44);
  gapBuf.copy(out, 44 + aData.length);
  b.data.copy(out, 44 + aData.length + gapBuf.length);
  return out;
}

/** Load one instant WAV clip from the approved nonverbal/verbal reactions library. */
function reactionWav(slotOrAlias, voice) {
  const picked = presets.pickReaction(slotOrAlias, { reactionsDir: opt(voice, 'ttsReactionsDir') });
  if (!picked) return null;
  try {
    return { wav: fs.readFileSync(picked.file), reaction: picked };
  } catch {
    return null;
  }
}

/** Frames enough for the text with room to breathe, so a sentence never runs on into babble. */
function framesFor(text) {
  const sec = String(text).length / 11 + 1.5; // Russian speech: ~11-15 characters a second
  return Math.min(MAX_FRAMES, Math.ceil(sec * 1.8 * FRAMES_PER_SEC));
}

/**
 * What one line needs before the engine: the spoken text, its preset's voice (registered with the server once per
 * start, from cached latents), a reaction clip, or a reaction alone (an instant clip, no engine at all).
 */
async function prepare(text, voice, { preset, emotion, branch, mode, reaction, signal } = {}) {
  signal?.throwIfAborted();
  const dir = presets.extractVoiceDirectives(text);
  const spoken = dir.text;
  const wantedReaction = reaction || dir.reaction;
  // Reaction-only utterance (e.g. "[react:laugh_full]"): instant 0 ms clip, no engine needed.
  if (!spoken && wantedReaction) {
    const reactOnly = reactionWav(wantedReaction, voice);
    if (reactOnly) {
      last = { ...last, preset: null, reaction: reactOnly.reaction.slot };
      return { reactOnly };
    }
  }
  if (!spoken) throw new Error('voice: пустой текст для озвучки');
  if (!(await ensure(voice))) throw new Error(`voice: ${last.error}`);
  signal?.throwIfAborted();
  const presetId = dir.preset || presets.inferPreset(spoken, { preset, emotion, branch, mode });
  const presetHit = presets.resolvePreset(presetId, { presetsDir: opt(voice, 'ttsPresetsDir'), requireFile: true });
  const compatibleReaction = wantedReaction
    ? presets.matchReactionToPreset(wantedReaction, presetId, { reactionsDir: opt(voice, 'ttsReactionsDir') })
    : null;
  const reactHit = compatibleReaction ? reactionWav(compatibleReaction, voice) : null;
  const name = presetHit ? presetHit.id : 'altair';
  if (!registered.has(name)) {
    await qw.register(url(voice), await qw.latents(voice, name, presetHit?.file || opt(voice, 'ttsRef')));
    registered.add(name);
  }
  // stresses as capital vowels (accent.js); the preset above was read from the plain text
  return { spoken: await accent.stress(spoken, voice), name, presetHit, reactHit };
}

async function speech(voice, p, { seed, format, timeoutMs, signal }) {
  const reqSignal = signal ? AbortSignal.any([AbortSignal.timeout(timeoutMs), signal]) : AbortSignal.timeout(timeoutMs);
  const res = await fetch(`${url(voice)}/v1/audio/speech`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(qw.speechBody(voice, { input: p.spoken, name: p.name, seed: seed ?? opt(voice, 'ttsSeed'), maxFrames: framesFor(p.spoken), format })),
    signal: reqSignal,
  });
  armIdle(voice);
  if (!res.ok) throw new Error(`voice: ${res.status} ${(await res.text()).slice(0, 200)}`);
  last = { ...last, preset: p.presetHit ? p.presetHit.id : 'default', reaction: p.reactHit?.reaction?.slot || null };
  return res;
}

/** One line in her voice: WAV bytes (24 kHz mono), with automatic emotional preset & optional reaction clip. */
async function synth(text, voice, { timeoutMs = 60000, seed, ...rest } = {}) {
  const p = await prepare(text, voice, rest);
  if (p.reactOnly) return p.reactOnly.wav;
  const res = await speech(voice, p, { seed, format: 'wav', timeoutMs, signal: rest.signal });
  let wav = Buffer.from(await res.arrayBuffer());
  if (p.reactHit) wav = concatWav(p.reactHit.wav, wav, { gapMs: 120 });
  return wav;
}

/**
 * The same line as it is made (2026-12-08): onPiece(wav) gets ~1.2 s first (she starts talking in about a second
 * instead of after the whole sentence), then pieces growing by 1.15x, cut between words; a reaction clip comes first.
 */
async function synthStream(text, voice, onPiece, { timeoutMs = 60000, seed, raw = false, ...rest } = {}) {
  const p = await prepare(text, voice, rest);
  if (p.reactOnly) return onPiece(p.reactOnly.wav);
  if (p.reactHit) await onPiece(p.reactHit.wav);
  const res = await speech(voice, p, { seed, format: 'pcm', timeoutMs, signal: rest.signal });
  await qw.streamPieces(res, onPiece, { raw });
}

/** WAV -> MP3 (what the chat window and the phone already play). */
function toMp3(wav, ffmpegBin = 'ffmpeg') {
  return new Promise((resolve, reject) => {
    const p = execFile(ffmpegBin, ['-v', 'error', '-f', 'wav', '-i', 'pipe:0', '-codec:a', 'libmp3lame', '-b:a', '96k', '-f', 'mp3', 'pipe:1'],
      { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024, windowsHide: true }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
    p.stdin.end(wav);
  });
}

const status = () => ({ ...last, running: Boolean(child) });

const listPresets = (voice) => presets.listPresets({ presetsDir: opt(voice, 'ttsPresetsDir') });
const listReactions = (voice) => presets.listReactions({ reactionsDir: opt(voice, 'ttsReactionsDir') });

module.exports = {
  DEFAULTS, ensure, stop, synth, synthStream, toMp3, status, missing, framesFor, url, usesIgpu, engine,
  presets, concatWav, parseWavPcm, reactionWav, listPresets, listReactions,
};
