'use strict';

// Her voice on qwentts.cpp (2026-12-08): the same Qwen3-TTS 1.7B Base, in a native GGML engine on the Radeon 780M.
// Bench (genesis-src/reports/voice-council-2026-12-08): 1.2x real time against 0.84x on llama-server, first audio
// in 0.26 s when streamed, the same text accuracy and voice match. Q8_0 talks at her old pace (Q4 drags ~20%),
// temperature 0.4 / 0.5 was Danyal's pick by ear.
//
// Each reference (altair_ref.wav and the 30 emotion presets) is encoded ONCE into .spk (speaker embedding) +
// .rvq (ICL codes) in a cache next to the presets, and registered with the server by name when it starts, so a
// line never pays for the reference again. The RTX is never visible to the engine (GGML_VK_VISIBLE_DEVICES).

const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');

const DEFAULTS = {
  qwBin: 'D:\\Capri\\tools\\qwentts.cpp\\build',
  qwModelsDir: 'D:\\Capri\\models\\tts\\qwentts',
  qwTalker: 'qwen-talker-1.7b-base-Q8_0.gguf',
  qwCodec: 'qwen-tokenizer-12hz-Q8_0.gguf',
  qwCacheDir: 'D:\\Capri\\models\\voice\\qwentts-cache',
  // Vulkan devices on this PC: 0 = RTX 4060 (the brain's), 1 = Radeon 780M. Only the Radeon is shown to the engine,
  // where it becomes Vulkan0.
  qwVisibleVk: '1',
  qwDevice: 'Vulkan0',
  // the talker's KV cache: 4096 positions by default (~450 MB); her lines need ~250 prompt + 512 frames at most
  qwMaxSeq: 1536,
  qwTemperature: 0.4,
  qwSubTemperature: 0.5,
};

const opt = (voice, k) => voice?.[k] ?? DEFAULTS[k];
const exe = (voice, name) => path.join(opt(voice, 'qwBin'), `${name}.exe`);
const model = (voice, k) => path.join(opt(voice, 'qwModelsDir'), opt(voice, k));
const engineEnv = (voice) => ({ ...process.env, GGML_VK_VISIBLE_DEVICES: String(opt(voice, 'qwVisibleVk')), QWENTTS_MAX_SEQ: String(opt(voice, 'qwMaxSeq')) });

/**
 * The model file stays mapped after its weights went to the Radeon (~1.9 GB of working set that nothing reads):
 * give those pages back to Windows. Bench 2026-12-08: 5.5 GB -> 39 MB, the next line just as fast.
 */
function trimWorkingSet(pid) {
  if (process.platform !== 'win32' || !pid || process.env.NODE_TEST_CONTEXT) return Promise.resolve(false);
  const ps = [
    "$sig='[DllImport(\"psapi.dll\")] public static extern bool EmptyWorkingSet(IntPtr hProcess);';",
    "$t=Add-Type -MemberDefinition $sig -Name AltairVoiceTrim -Namespace Win32 -PassThru;",
    `$p=Get-Process -Id ${Number(pid)} -ErrorAction SilentlyContinue; if ($p) { [void]$t::EmptyWorkingSet($p.Handle) }`,
  ].join(' ');
  return new Promise((resolve) => execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', ps], { windowsHide: true, timeout: 8000 }, (err) => resolve(!err)));
}

/** The engine's files that are missing (an empty list means it can run). */
function missing(voice) {
  return [exe(voice, 'tts-server'), exe(voice, 'qwen-codec'), model(voice, 'qwTalker'), model(voice, 'qwCodec')]
    .filter((p) => !fs.existsSync(p));
}

/** tts-server command line for a port. */
function serverArgs(voice, port) {
  return ['--model', model(voice, 'qwTalker'), '--codec', model(voice, 'qwCodec'), '--device', opt(voice, 'qwDevice'),
    '--host', '127.0.0.1', '--port', String(port), '--lang', 'Russian', '--alias', 'altair'];
}

/** A cache entry is fresh while the reference WAV keeps its size and time. */
const signature = (st) => `${st.size}:${Math.round(st.mtimeMs)}`;

/**
 * The cached latents of one reference: { name, spk, rvq, text }, encoded by qwen-codec on first use (a few seconds,
 * once per reference ever). `name` is the voice name the server knows it by.
 */
function latents(voice, name, wavFile) {
  const dir = opt(voice, 'qwCacheDir');
  fs.mkdirSync(dir, { recursive: true });
  const st = fs.statSync(wavFile);
  const base = path.join(dir, name);
  const txtFile = wavFile.replace(/\.wav$/i, '.txt');
  const text = fs.existsSync(txtFile) ? fs.readFileSync(txtFile, 'utf8').trim() : '';
  const sigFile = `${base}.sig`;
  const fresh = fs.existsSync(`${base}.spk`) && fs.existsSync(`${base}.rvq`) && fs.existsSync(sigFile)
    && fs.readFileSync(sigFile, 'utf8') === signature(st);
  if (fresh) return Promise.resolve({ name, spk: `${base}.spk`, rvq: `${base}.rvq`, text });
  // qwen-codec names its output after the input, next to it: encode a copy that lives in the cache
  fs.copyFileSync(wavFile, `${base}.wav`);
  return new Promise((resolve, reject) => {
    execFile(exe(voice, 'qwen-codec'), ['--model', model(voice, 'qwCodec'), '--talker', model(voice, 'qwTalker'),
      '--device', opt(voice, 'qwDevice'), '-i', `${base}.wav`], { env: engineEnv(voice), windowsHide: true, timeout: 120000 }, (err) => {
      try { fs.rmSync(`${base}.wav`, { force: true }); } catch {}
      if (err || !fs.existsSync(`${base}.spk`) || !fs.existsSync(`${base}.rvq`)) return reject(new Error(`voice: эталон «${name}» не закодировался${err ? `: ${err.message}` : ''}`));
      fs.writeFileSync(sigFile, signature(st));
      resolve({ name, spk: `${base}.spk`, rvq: `${base}.rvq`, text });
    });
  });
}

/** Registers cached latents with a running server under their name. */
async function register(baseUrl, lat) {
  const res = await fetch(`${baseUrl}/v1/audio/voices`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: lat.name, ref_text: lat.text, spk_b64: fs.readFileSync(lat.spk).toString('base64'), rvq_b64: fs.readFileSync(lat.rvq).toString('base64') }),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`voice: голос «${lat.name}» не зарегистрирован: ${res.status} ${(await res.text()).slice(0, 160)}`);
}

/** The request body of one line. */
function speechBody(voice, { input, name, seed, maxFrames, format = 'wav' }) {
  return {
    input,
    voice: name,
    language: 'Russian',
    response_format: format,
    seed,
    ...(maxFrames && { max_new_tokens: maxFrames }),
    temperature: opt(voice, 'qwTemperature'),
    subtalker_temperature: opt(voice, 'qwSubTemperature'),
  };
}

const SR = 24000; // 24 kHz mono s16le
const wavOf = (pcm) => {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0, 'ascii'); h.writeUInt32LE(36 + pcm.length, 4); h.write('WAVE', 8, 'ascii');
  h.write('fmt ', 12, 'ascii'); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(SR, 24); h.writeUInt32LE(SR * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  h.write('data', 36, 'ascii'); h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
};

/**
 * Where to cut a piece of a streamed line, as a byte offset (even).
 * First choice: the middle of a real pause between words — at least 60 ms below 6 % of the stretch's average
 * level — nearest to `targetBytes`, looking `searchSec` back and `aheadBytes` forward. The call measure of
 * 21.12 heard the joints inside words: the quietest 20 ms of a word (a stop consonant) often won over a pause.
 * Fallback when the stretch has no such pause: the quietest 20 ms in the last `searchSec`, as before.
 */
function quietCut(pcm, targetBytes, searchSec = 0.4, aheadBytes = 0) {
  const step = Math.round(SR * 0.01) * 2; // 10 ms
  const lo = Math.max(step, targetBytes - Math.round(SR * searchSec) * 2);
  const hi = Math.min(pcm.length, targetBytes + aheadBytes);
  const energies = [];
  for (let at = lo; at + step <= hi; at += step) {
    let e = 0;
    for (let i = at; i < at + step; i += 2) { const v = pcm.readInt16LE(i); e += v * v; }
    energies.push(e / (step / 2));
  }
  const avg = energies.reduce((a, e) => a + e, 0) / Math.max(1, energies.length);
  const thr = avg * 0.06;
  const minRun = 6; // 60 ms
  let best = -1; let bestDist = Infinity;
  for (let i = 0; i < energies.length;) {
    if (energies[i] >= thr) { i++; continue; }
    let j = i; while (j < energies.length && energies[j] < thr) j++;
    if (j - i >= minRun) {
      const mid = lo + Math.floor((i + j) / 2) * step;
      const dist = Math.abs(mid - targetBytes);
      if (dist < bestDist) { bestDist = dist; best = mid; }
    }
    i = j;
  }
  if (best > 0) return best - (best % 2);
  const win = Math.round(SR * 0.02) * 2;
  const from = Math.max(win, targetBytes - Math.round(SR * searchSec) * 2);
  let q = targetBytes; let qE = Infinity;
  for (let at = from; at + win <= targetBytes; at += win / 2) {
    let e = 0;
    for (let i = at; i < at + win; i += 2) { const v = pcm.readInt16LE(i); e += v * v; }
    if (e < qE) { qE = e; q = at + win / 2; }
  }
  return q - (q % 2);
}

/**
 * Streams one line as WAV pieces cut at quiet points; onPiece(wav) is awaited in order. The first is ~`firstSec`
 * (her voice starts in about a second), each next one at most `grow` times the last: the engine makes ~1.2 s of
 * audio a second, and a player waits for a whole piece, so a piece longer than that would not be ready when the one
 * playing ends (bench 2026-12-08: 1.2 s then 4 s left a 1.5 s hole). Capped at `maxSec`.
 */
async function streamPieces(res, onPiece, { firstSec = 1.2, grow = 1.15, maxSec = 6, raw = false } = {}) {
  let buf = Buffer.alloc(0);
  let sent = 0;
  const reader = res.body.getReader();
  if (raw) {
    // a continuous consumer (one Opus stream per turn, 2026-12-21): every block as it comes, no cutting
    let carry = Buffer.alloc(0);
    for (;;) {
      const { value, done } = await reader.read();
      if (value?.length) {
        const all = carry.length ? Buffer.concat([carry, Buffer.from(value)]) : Buffer.from(value);
        const even = all.length - (all.length % 2);
        carry = all.subarray(even);
        if (even) await onPiece(wavOf(all.subarray(0, even)));
      }
      if (done) return;
    }
  }
  for (;;) {
    const { value, done } = await reader.read();
    if (value?.length) buf = Buffer.concat([buf, Buffer.from(value)]);
    for (;;) {
      const target = Math.round(SR * Math.min(maxSec, firstSec * grow ** sent)) * 2;
      // look a little past the target too, so the cut can land in a pause between words (more for later pieces:
      // the first one decides how soon her voice starts)
      const ahead = Math.round(SR * (sent === 0 ? 0.25 : 0.5)) * 2;
      if (buf.length < target + Math.max(ahead, SR * 0.1 * 2)) break;
      const cut = quietCut(buf, target, sent === 0 ? 0.4 : 0.7, ahead);
      await onPiece(wavOf(buf.subarray(0, cut)));
      buf = buf.subarray(cut);
      sent++;
    }
    if (done) break;
  }
  if (buf.length > SR * 0.05 * 2) await onPiece(wavOf(buf));
}

module.exports = { DEFAULTS, quietCut, streamPieces, wavOf, missing, serverArgs, engineEnv, latents, register, speechBody, signature, trimWorkingSet };
