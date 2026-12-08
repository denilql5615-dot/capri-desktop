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

module.exports = { DEFAULTS, missing, serverArgs, engineEnv, latents, register, speechBody, signature, trimWorkingSet };
