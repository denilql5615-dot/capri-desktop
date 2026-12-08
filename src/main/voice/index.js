'use strict';

// Her own voice (2026-12-02): Qwen3-TTS 1.7B Base Q4 in llama.cpp's llama-server, cloning the reference
// voice made for her (D:\Capri\models\voice\altair_ref.wav, a VoiceDesign take Danyal chose). One process
// on 127.0.0.1, started on the first line she says, stopped after a quiet spell to give the GPU back,
// brought back after a crash (at most 3 times a minute). Replaces VoiceStudio (still selectable).
// Bench: genesis-src/reports + Obsidian «Голос Альтаир»: similarity 0.84, ~0.6x real time on the RTX 4060.
// 2026-12-08: the same model on qwentts.cpp (voice/qwentts.js) is the engine when it is installed: 1.2x real time on
// the Radeon instead of 0.84x, references encoded once. ttsBackend 'llama' brings llama-server back.

const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFile } = require('node:child_process');
const presets = require('./presets');
const qw = require('./qwentts');

const OLLAMA_LIB_DIR = path.join(process.env.LOCALAPPDATA || 'C:\\Users\\user\\AppData\\Local', 'Programs', 'Ollama', 'lib', 'ollama');
const OLLAMA_VULKAN_DIR = path.join(OLLAMA_LIB_DIR, 'vulkan');
const OLLAMA_LLAMA_SERVER = path.join(OLLAMA_LIB_DIR, 'llama-server.exe');
const CUDA_LLAMA_SERVER = 'D:\\Capri\\tools\\llama.cpp\\llama-server.exe';

// Prefer Radeon 780M iGPU (Vulkan1, 0 MiB RTX 4060 VRAM) so Inkling 64K stays hot on RTX 4060 without eviction.
const hasVulkanTtsServer = () => fs.existsSync(OLLAMA_LLAMA_SERVER) && fs.existsSync(OLLAMA_VULKAN_DIR);

const DEFAULTS = {
  ttsServer: hasVulkanTtsServer() ? OLLAMA_LLAMA_SERVER : CUDA_LLAMA_SERVER,
  ttsCwd: hasVulkanTtsServer() ? OLLAMA_VULKAN_DIR : path.dirname(CUDA_LLAMA_SERVER),
  ttsDevice: hasVulkanTtsServer() ? 'Vulkan1' : 'CUDA0',
  ttsDir: 'D:\\Capri\\models\\tts\\gguf',
  ttsModelFile: 'Qwen3-TTS-12Hz-1.7B-Base-Q4_K_M.gguf',
  // our own codec conversion WITH the reference encoder (ggml-org's lacks it): the voice continues the
  // reference itself (ICL) — closer timbre, its breathing and intonation (Danyal's pick, 2026-12-02)
  ttsMmprojFile: 'mmproj-Qwen3-TTS-12Hz-1.7B-Base-Q8_0-icl.gguf',
  ttsRef: 'D:\\Capri\\models\\voice\\altair_ref.wav',
  ttsPresetsDir: presets.DEFAULTS.presetsDir,
  ttsReactionsDir: presets.DEFAULTS.reactionsDir,
  ttsSeed: 3, // the take Danyal liked best; a fixed seed keeps her delivery the same from line to line
  ttsPort: 8767,
  ttsIdleMin: 3,
  ttsCtx: 2048, // a line of text + up to 512 audio frames; the server default reserved ~3 GB of VRAM
  ttsBackend: 'auto', // 'auto': qwentts.cpp when installed, else llama-server; 'llama': llama-server
  ...qw.DEFAULTS,
};
const START_TIMEOUT_MS = 90000;
const FRAMES_PER_SEC = 12.5; // the 12 Hz codec
const MAX_FRAMES = 512;

let child = null;
let ready = null;
let last = { ok: false, error: 'не запускалась' };
let restarts = [];
let idleTimer = null;
const refCache = new Map();
let stopping = false;
let registered = new Set(); // voices the running qwentts server knows by name

const opt = (voice, k) => voice?.[k] ?? DEFAULTS[k];
const url = (voice) => `http://127.0.0.1:${opt(voice, 'ttsPort')}`;
/** 'qwentts' or 'llama': which engine speaks for her. */
const engine = (voice) => (opt(voice, 'ttsBackend') !== 'llama' && !qw.missing(voice).length ? 'qwentts' : 'llama');
const usesIgpu = (voice) => engine(voice) === 'qwentts' || /^vulkan1$/i.test(String(opt(voice, 'ttsDevice') || '').trim());

function missing(voice) {
  if (engine(voice) === 'qwentts') return [opt(voice, 'ttsRef')].filter((p) => !fs.existsSync(p));
  const need = [opt(voice, 'ttsServer'), path.join(opt(voice, 'ttsDir'), opt(voice, 'ttsModelFile')),
    path.join(opt(voice, 'ttsDir'), opt(voice, 'ttsMmprojFile')), opt(voice, 'ttsRef')];
  return need.filter((p) => !fs.existsSync(p));
}

async function healthy(voice) {
  try { const r = await fetch(`${url(voice)}${engine(voice) === 'qwentts' ? '/v1/models' : '/health'}`, { signal: AbortSignal.timeout(1500) }); return r.ok; } catch { return false; }
}

/** Start her voice if it is not running; resolves true when it answers. */
function ensure(voice) {
  armIdle(voice);
  if (ready) return ready;
  const gone = missing(voice);
  if (gone.length) { last = { ok: false, error: `нет файлов голоса: ${gone.join(', ')}` }; return Promise.resolve(false); }
  stopping = false;
  registered = new Set();
  const useQw = engine(voice) === 'qwentts';
  const serverBin = useQw ? path.join(opt(voice, 'qwBin'), 'tts-server.exe') : opt(voice, 'ttsServer');
  const device = String(opt(voice, 'ttsDevice') || '').trim();
  const serverCwd = voice?.ttsCwd || (serverBin === OLLAMA_LLAMA_SERVER && /^vulkan/i.test(device) ? OLLAMA_VULKAN_DIR : path.dirname(serverBin));
  const args = useQw ? qw.serverArgs(voice, opt(voice, 'ttsPort')) : [
    '-m', path.join(opt(voice, 'ttsDir'), opt(voice, 'ttsModelFile')),
    '-mm', path.join(opt(voice, 'ttsDir'), opt(voice, 'ttsMmprojFile')),
    ...(device ? ['--device', device, '--fit', 'off'] : []),
    '-ngl', '99', '--host', '127.0.0.1', '--port', String(opt(voice, 'ttsPort')), '--no-webui', '--tts-lang', 'ru', '-np', '1', '-c', String(opt(voice, 'ttsCtx')),
    '-b', '256', '-ub', '128', // small batches: ~2.7 GB instead of 3.1, fast warm synth (~1.04x RT on Radeon 780M)
    '-lm', 'none', // no memory-mapped copy of the model in RAM
  ];
  const procEnv = useQw ? qw.engineEnv(voice) : serverBin === OLLAMA_LLAMA_SERVER
    ? { ...process.env, PATH: `${serverCwd};${OLLAMA_LIB_DIR};${process.env.PATH || ''}` }
    : process.env;
  const proc = spawn(serverBin, args, { cwd: serverCwd, env: procEnv, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
  child = proc;
  let tail = '';
  proc.stderr.on('data', (d) => { tail = (tail + d).slice(-2000); });
  ready = new Promise((resolve) => {
    const t0 = Date.now();
    const poll = async () => {
      if (child !== proc) return resolve(false);
      if (await healthy(voice)) { last = { ok: true, port: opt(voice, 'ttsPort'), device: device || 'auto', loadMs: Date.now() - t0 }; return resolve(true); }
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
  if (child) { try { child.kill(); } catch {} }
  child = null; ready = null;
}

function reference(voice, fileOverride = null) {
  const file = fileOverride || opt(voice, 'ttsRef');
  const stat = fs.statSync(file);
  const cached = refCache.get(file);
  if (!cached || cached.mtime !== stat.mtimeMs) {
    const txt = file.replace(/\.wav$/i, '.txt');
    const entry = {
      file,
      mtime: stat.mtimeMs,
      b64: fs.readFileSync(file).toString('base64'),
      text: fs.existsSync(txt) ? fs.readFileSync(txt, 'utf8').trim() : '',
    };
    refCache.set(file, entry);
    return entry;
  }
  return cached;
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

/** One line in her voice: WAV bytes (24 kHz mono), with automatic emotional preset & optional reaction clip. */
async function synth(text, voice, { timeoutMs = 60000, seed, preset, emotion, branch, mode, reaction, signal } = {}) {
  signal?.throwIfAborted();
  const dir = presets.extractVoiceDirectives(text);
  const spoken = dir.text;
  const wantedReaction = reaction || dir.reaction;

  // Reaction-only utterance (e.g. "[react:laugh_full]"): instant 0 ms clip, no llama-server needed.
  if (!spoken && wantedReaction) {
    const reactOnly = reactionWav(wantedReaction, voice);
    if (reactOnly) {
      last = { ...last, preset: null, reaction: reactOnly.reaction.slot };
      return reactOnly.wav;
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
  const reqSignal = signal
    ? AbortSignal.any([AbortSignal.timeout(timeoutMs), signal])
    : AbortSignal.timeout(timeoutMs);
  let wav;
  if (engine(voice) === 'qwentts') {
    // the preset's own reference, registered once per server start from its cached latents
    const name = presetHit ? presetHit.id : 'altair';
    if (!registered.has(name)) {
      await qw.register(url(voice), await qw.latents(voice, name, presetHit?.file || opt(voice, 'ttsRef')));
      registered.add(name);
    }
    const res = await fetch(`${url(voice)}/v1/audio/speech`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(qw.speechBody(voice, { input: spoken, name, seed: seed ?? opt(voice, 'ttsSeed'), maxFrames: framesFor(spoken) })),
      signal: reqSignal,
    });
    armIdle(voice);
    if (!res.ok) throw new Error(`voice: ${res.status} ${(await res.text()).slice(0, 200)}`);
    wav = Buffer.from(await res.arrayBuffer());
  } else {
    const ref = reference(voice, presetHit?.file || null);

    const body = {
      input: spoken,
      lang: 'ru',
      speaker_ref_b64: ref.b64,
      ...(ref.text && { speaker_ref_text: ref.text }),
      n_predict: framesFor(spoken),
      response_format: 'wav',
      seed: seed ?? opt(voice, 'ttsSeed'),
    };
    const res = await fetch(`${url(voice)}/tts`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: reqSignal,
    });
    armIdle(voice);
    if (!res.ok) throw new Error(`voice: ${res.status} ${(await res.text()).slice(0, 200)}`);
    wav = Buffer.from(await res.arrayBuffer());
  }
  if (reactHit) wav = concatWav(reactHit.wav, wav, { gapMs: 120 });
  last = { ...last, preset: presetHit ? presetHit.id : 'default', reaction: reactHit?.reaction?.slot || null };
  return wav;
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
  DEFAULTS, ensure, stop, synth, toMp3, status, missing, framesFor, url, usesIgpu, engine,
  presets, concatWav, parseWavPcm, reactionWav, listPresets, listReactions,
};
