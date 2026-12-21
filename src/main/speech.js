'use strict';

// Her voice, both ways, through local servers that speak the OpenAI audio protocol:
// what you say, written down by her ears (ears/: GigaAM-Multilingual-v2 with voices, sounds and emotions,
// on the processor) or, only if you pick it (voice.sttEngine 'whisper'), the old Whisper server
// (D:\Capri\services\whisper-server); what she answers, said in her own voice (voice/: Qwen3-TTS in
// llama.cpp, since 2026-12-02) or, if picked (voice.ttsEngine 'voicestudio'), by VoiceStudio. Recordings
// are sent to those local servers only and never kept.

const fs = require('node:fs');
const ears = require('./ears');
const herVoice = require('./voice');
const { forSpeech: speakable } = require('./voice/normalize');
const path = require('node:path');
const { spawn } = require('node:child_process');

const WHISPER_DIR = process.env.CAPRI_WHISPER_DIR || 'D:\\Capri\\services\\whisper-server';
const STT_TIMEOUT_MS = 60000;
const TTS_TIMEOUT_MS = 60000; // her own voice: ~0.6x real time, plus a cold start of a few seconds
const WHISPER_BOOT_MS = 60000; // large-v3-turbo onto the graphics card
const MAX_SPOKEN = 1200; // a long answer is read in the panel; she says the start of it

const base = (url) => String(url || '').replace(/\/+$/, '');
const isLocal = (url) => {
  try {
    return /^(127\.0\.0\.1|localhost)$/.test(new URL(url).hostname);
  } catch {
    return false;
  }
};

async function post(url, init, ms) {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(ms) });
  if (!res.ok) {
    const body = (await res.text().catch(() => '')).slice(0, 200);
    throw new Error(`${res.status} ${body}`.trim());
  }
  return res;
}

// For the always-on stream (listen.js): plain Russian phrases, no names. Given a list of names to expect,
// Whisper makes a short "да" into "Капри, Клод, собери документ…" (measured); with none, it drifts into
// other languages.
const WAKE_PROMPT = 'Привет. Открой ютуб. Который час? Да. Нет. Давай, на час.';

const usesEars = (voice = {}) => (voice.sttEngine || 'ears') === 'ears';
/** Where media transcription (/transcribe, the video engine) sends audio: her ears, or Whisper if picked. */
const sttBase = (voice = {}) => (usesEars(voice) ? ears.url(voice) : String(voice.sttUrl || 'http://127.0.0.1:8765').replace(/\/v1\/?$/, ''));

/** What you said, as text (16 kHz mono WAV in). `wake`: a bit of the always-on stream (text only, quick). */
async function transcribe(wav, voice, { wake = false } = {}) {
  return (await hear(wav, voice, { wake })).text;
}

/** What you said and how: { text, ears } — ears (her ears only): speakers, sounds, emotion, summary, tagged text. */
async function hear(wav, voice, { wake = false } = {}) {
  if (usesEars(voice)) {
    if (!(await ears.ensure(voice))) throw new Error(`ears: ${ears.status().error}`);
    const form = new FormData();
    form.append('file', new Blob([wav], { type: 'audio/wav' }), 'speech.wav');
    form.append('mode', wake ? 'wake' : 'command');
    const res = await post(`${ears.url(voice)}/v1/audio/transcriptions`, { method: 'POST', body: form }, STT_TIMEOUT_MS);
    const json = await res.json();
    return { text: String(json.text || '').trim(), ears: json.ears || null };
  }
  return { text: await whisperText(wav, voice, { wake }), ears: null };
}

async function whisperText(wav, voice, { wake = false } = {}) {
  const form = new FormData();
  form.append('file', new Blob([wav], { type: 'audio/wav' }), 'speech.wav');
  form.append('model', voice.sttModel);
  if (voice.sttLang) form.append('language', voice.sttLang);
  const prompt = wake ? WAKE_PROMPT : voice.sttPrompt;
  if (prompt) form.append('prompt', prompt); // else the server's own, which lists names: the same trap
  const res = await post(`${base(voice.sttUrl)}/audio/transcriptions`, { method: 'POST', body: form }, STT_TIMEOUT_MS);
  const json = await res.json();
  return String(json.text || '').trim();
}

const usesOwnVoice = (voice) => (voice?.ttsEngine || 'altair') === 'altair';

/** Her line, as mp3 bytes. Markdown, emoji and [voice:...]/[react:...] tags are handled cleanly. */
async function speak(text, voiceIn, opts = {}) {
  // a caller may switch stress marks off for its line (calls do, 21.12)
  const voice = opts?.accentMode ? { ...voiceIn, accentMode: opts.accentMode } : voiceIn;
  const dir = herVoice.presets.extractVoiceDirectives(text);
  const clean = dir.text;
  const speakOpts = {
    timeoutMs: TTS_TIMEOUT_MS,
    ...(opts?.seed !== undefined && { seed: opts.seed }),
    ...((opts?.preset || dir.preset) && { preset: opts?.preset || dir.preset }),
    ...(opts?.emotion && { emotion: opts.emotion }),
    ...(opts?.branch && { branch: opts.branch }),
    ...(opts?.mode && { mode: opts.mode }),
    ...((opts?.reaction || dir.reaction) && { reaction: opts?.reaction || dir.reaction }),
  };
  if (usesOwnVoice(voice)) {
    // numbers, dates, code and names as she should say them (voice/normalize.js); from tag-stripped raw text so it sees backticks
    const spoken = speakable(clean).slice(0, MAX_SPOKEN * 2);
    if (!spoken && !speakOpts.reaction) return null;
    return new Uint8Array(await herVoice.toMp3(await herVoice.synth(spoken, voice, speakOpts)));
  }
  const input = clean
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/[*_`#>~|]/g, '')
    .replace(/\p{Extended_Pictographic}/gu, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_SPOKEN);
  if (!input) return null;
  const res = await post(`${base(voice.ttsUrl)}/audio/speech`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: voice.ttsModel, voice: voice.ttsVoice, input, response_format: 'mp3' }),
  }, TTS_TIMEOUT_MS);
  return new Uint8Array(await res.arrayBuffer());
}

/** A failed transcription in words you can act on ("fetch failed" says nothing). */
function sttError(err, voice) {
  const msg = err?.message || String(err);
  if (usesEars(voice)) {
    return /^ears:/.test(msg) ? `Уши Альтаир не запустились: ${msg.slice(5).trim()}` : `Уши Альтаир не расслышали: ${msg}`;
  }
  if (/fetch failed|ECONNREFUSED|timed out|aborted/i.test(msg)) {
    return isLocal(voice.sttUrl)
      ? 'Whisper не отвечает. Запусти start.bat в папке whisper-server или напиши текстом.'
      : 'Сервер распознавания речи недоступен. Проверь сеть или напиши текстом.';
  }
  return `Распознавание речи не сработало: ${msg}`;
}

// The local Whisper server, started by her so voice works without a separate window. Only for the
// default local address, and only what she started is stopped: a server you started stays up.
let whisper = null;

async function up(url) {
  try {
    return (await fetch(url, { signal: AbortSignal.timeout(1500) })).ok;
  } catch {
    return false;
  }
}

// At her start, and before each transcription: a server that went away since (another app that had
// started it quit) comes back. With `wait`, until it answers (the model takes a while to load).
async function ensureWhisper(voice, { wait = false, dir = WHISPER_DIR } = {}) {
  if (!voice.stt || usesEars(voice)) return; // Whisper only when you picked it
  let u;
  try {
    u = new URL(voice.sttUrl);
  } catch {
    return;
  }
  if (!isLocal(voice.sttUrl) || u.port !== '8765') return; // server.py's fixed address
  const health = `${u.protocol}//${u.host}/health`;
  if (await up(health)) return;
  if (!whisper) startWhisper(dir);
  for (let t = Date.now(); wait && whisper && Date.now() - t < WHISPER_BOOT_MS;) {
    await new Promise((r) => setTimeout(r, 1000));
    if (await up(health)) return;
  }
}

function startWhisper(dir) {
  const python = path.join(dir, '.venv', 'Scripts', 'python.exe');
  const script = process.env.CAPRI_WHISPER_DIR ? path.join(dir, 'server.py')
    : path.join(__dirname, 'whisper-server.py').replace(/([\\/])app\.asar([\\/])/, '$1app.asar.unpacked$2');
  if (!fs.existsSync(python) || !fs.existsSync(script)) return; // setup.bat never ran
  const child = spawn(python, [script], { cwd: dir, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
  let tail = '';
  child.stderr.on('data', (d) => { tail = (tail + d).slice(-600); });
  child.on('exit', (code) => {
    if (whisper === child) whisper = null;
    if (code) console.warn('[capri] local Whisper exited', code, tail.replace(/\s+/g, ' ').slice(-300));
  });
  child.on('error', (err) => {
    console.warn('[capri] local Whisper failed to start:', err.message);
    if (whisper === child) whisper = null;
  });
  whisper = child;
}

function stopWhisper() {
  const child = whisper;
  whisper = null;
  if (child && !child.killed) child.kill();
}

const stopVoice = () => herVoice.stop();
const usesIgpuVoice = (voice) => herVoice.usesIgpu(voice);
const stripVoiceTags = (text) => herVoice.presets.stripVoiceTags(text);

module.exports = {
  transcribe, hear, speak, stopVoice, usesIgpuVoice, sttError, ensureWhisper, stopWhisper, sttBase, usesEars, usesOwnVoice,
  stripVoiceTags, voicePresets: herVoice.presets,
};
