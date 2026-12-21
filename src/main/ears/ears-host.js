'use strict';

// Her ears (2026-12-01): one local process that hears for every part of her. Silero VAD cuts speech,
// GigaAM-Multilingual-v2 writes it down, CAM++ tells voices apart (and knows the ones you taught it),
// CED names the sounds around, emotion2vec+ base hears the tone (in emo-host.js, its own process).
// All on the processor; the graphics card stays for her models. It answers like an OpenAI
// /audio/transcriptions server on 127.0.0.1, so her voice, /transcribe and the video engine use it as they
// used Whisper, and get speakers, sounds, emotions and a summary on top. Audio is never kept.
//
// Started by ears/index.js with argv[2] = JSON { dir, port, data, threads }.

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { fork } = require('node:child_process');
const P = require('./pipeline');
const { createCallEmotionObserver } = require('./call-emotion');
const { analyzeCallCed } = require('./call-ced');
const { createCallCam } = require('./call-cam');
const { callEarNames, safeCallExtras, isCallEarScope } = require('./call-extras');

const opts = JSON.parse(process.argv[2] || '{}');
const DIR = opts.dir || 'D:\\Capri\\models\\ears';
const PORT = opts.port || 8766;
const SPEAKERS_FILE = path.join(opts.data || DIR, 'speakers.json');
const MAX_BODY = 512 * 1024 * 1024; // a long recording as 16 kHz WAV: ~4.5 h
const SEG_MAX = 25; // seconds: the ASR model takes up to 30

const sherpa = require('sherpa-onnx-node');
const t0 = Date.now();
const asr = new sherpa.OfflineRecognizer({
  featConfig: { sampleRate: P.SR, featureDim: 80 },
  modelConfig: {
    transducer: { encoder: path.join(DIR, 'gigaam-ml-v2', 'encoder.int8.onnx'), decoder: path.join(DIR, 'gigaam-ml-v2', 'decoder.onnx'), joiner: path.join(DIR, 'gigaam-ml-v2', 'joiner.onnx') },
    tokens: path.join(DIR, 'gigaam-ml-v2', 'tokens.txt'), numThreads: opts.threads || 4, provider: 'cpu', modelType: 'nemo_transducer',
  },
});
const cedDir = path.join(DIR, opts.ced || 'ced-base');
// CED and the emotion child sleep (2026-12-09, Danyal): only the wake-word path (VAD + GigaAM + CAM++) stays loaded;
// the sound tagger and emotion2vec (~1.5 GB together) come up on the first real request and go after SLEEP_MS idle.
let ced = null;
const cedModel = () => (ced ||= new sherpa.AudioTagging({ model: { ced: path.join(cedDir, 'model.int8.onnx'), numThreads: 2 }, labels: path.join(cedDir, 'class_labels_indices.csv'), topK: 15 })); // 15: genres and instruments sit right under "Music"
const spk = new sherpa.SpeakerEmbeddingExtractor({ model: path.join(DIR, 'campplus_zh_en.onnx'), numThreads: 2 });
const vadConfig = { sileroVad: { model: path.join(DIR, 'silero_vad.onnx'), threshold: 0.5, minSilenceDuration: 0.5, minSpeechDuration: 0.25, windowSize: 512, maxSpeechDuration: SEG_MAX }, sampleRate: P.SR, numThreads: 1 };

// emotion in its own process (two onnxruntime versions can't share one)
let emo = null; let emoLabels = null; let emoSeq = 0; const emoWait = new Map();
let emoCal = null; // calibration.json next to the model: emotion2vec read the Russian way (pipeline.readEmotion)
try { emoCal = JSON.parse(fs.readFileSync(path.join(DIR, 'emotion2vec-base', 'calibration.json'), 'utf8')); } catch { emoCal = null; }
let emoReady = Promise.resolve(false); // resolves when the emotion model has warmed up (or failed)
function startEmotion() {
  let done; emoReady = new Promise((r) => { done = r; });
  emo = fork(path.join(__dirname, 'emo-host.js'), [], { serialization: 'advanced', stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  emo.on('message', (m) => {
    if (m.loaded) { emoLabels = m.labels; done(true); return; }
    const w = emoWait.get(m.id); if (!w) return; emoWait.delete(m.id);
    m.error ? w.reject(new Error(m.error)) : w.resolve(m.logits);
  });
  emo.on('exit', () => {
    done(false); emo = null; emoLabels = null; for (const w of emoWait.values()) w.reject(new Error('emotion process ended')); emoWait.clear(); });
  emo.send({ load: path.join(DIR, 'emotion2vec-base'), threads: 2 });
}
const SLEEP_MS = opts.sleepMs || 3 * 60 * 1000;
let heavyRuns = 0; let sleepTimer = null;
/** A real request (not the wake word): bring the heavy part up and keep it while any such request runs. */
function wakeHeavy() {
  heavyRuns++; clearTimeout(sleepTimer);
  if (!emo) startEmotion();
}
/** The request is done: once nothing runs for SLEEP_MS, the emotion child and CED go to sleep. */
function doneHeavy() {
  heavyRuns = Math.max(0, heavyRuns - 1);
  if (heavyRuns) return;
  clearTimeout(sleepTimer);
  sleepTimer = setTimeout(() => {
    if (heavyRuns) return;
    if (emo) { try { emo.kill(); } catch {} }
    ced = null; global.gc?.();
  }, SLEEP_MS);
  sleepTimer.unref?.();
}
const emotionOf = (samples) => (!emo || !emoLabels ? Promise.resolve(null) : new Promise((resolve, reject) => {
  const id = ++emoSeq; emoWait.set(id, { resolve, reject }); emo.send({ id, samples });
}).then((logits) => P.readEmotion(logits, emoLabels, emoCal)).catch(() => null));

let speakersCache = null;
function speakers() {
  if (!speakersCache) {
    try { speakersCache = JSON.parse(fs.readFileSync(SPEAKERS_FILE, 'utf8')); } catch { speakersCache = {}; }
  }
  return speakersCache;
}
function saveSpeakers() {
  fs.mkdirSync(path.dirname(SPEAKERS_FILE), { recursive: true });
  fs.writeFileSync(SPEAKERS_FILE, JSON.stringify(speakersCache));
}

function text(samples) {
  const st = asr.createStream(); st.acceptWaveform({ samples, sampleRate: P.SR }); asr.decode(st);
  return String(asr.getResult(st).text || '').trim();
}
function voiceprint(samples) {
  const st = spk.createStream(); st.acceptWaveform({ samples, sampleRate: P.SR }); st.inputFinished();
  return spk.compute(st, false); // Electron forbids external buffers: copy
}
function sounds(samples) {
  const m = cedModel(); const st = m.createStream(); st.acceptWaveform({ samples, sampleRate: P.SR });
  return m.compute(st).map((e) => ({ name: e.name, prob: e.prob }));
}
function cut(samples) {
  const v = new sherpa.Vad(vadConfig, Math.ceil(samples.length / P.SR) + 30);
  for (let i = 0; i < samples.length; i += 512) v.acceptWaveform(samples.subarray(i, i + 512));
  v.flush();
  const out = [];
  while (!v.isEmpty()) { const f = v.front(false); out.push({ start: f.start / P.SR, samples: Float32Array.from(f.samples) }); v.pop(); }
  return out;
}

// Her own voice (2026-12-02): a sample of it lets the sentry ignore «Альтаир» said by HER — from her speakers,
// a recording or a test file — instead of waking on herself. Loaded on first use; cosine on CAM++ prints.
const SELF_MATCH = Number(opts.selfMatch || 0.65);
let selfPrint;
function selfVoice() {
  if (selfPrint !== undefined) return selfPrint;
  selfPrint = null;
  try {
    if (opts.selfVoice && fs.existsSync(opts.selfVoice)) {
      const v = voiceprint(P.readWav(fs.readFileSync(opts.selfVoice)));
      const n = Math.hypot(...v); selfPrint = Array.from(v, (x) => x / n);
    }
  } catch (err) { console.warn('[ears] self voice:', err.message); }
  return selfPrint;
}
function selfSimilarity(samples) {
  const me = selfVoice();
  if (!me || samples.length < 0.8 * P.SR) return null;
  const v = voiceprint(samples); const n = Math.hypot(...v) || 1;
  let c = 0; for (let i = 0; i < v.length; i++) c += (v[i] / n) * me[i];
  return +c.toFixed(3);
}

/** mode: "wake" (text only, quick), "command" (one phrase, everything), "full" (a recording, cut by VAD). */
async function analyze(samples, mode) {
  const duration = samples.length / P.SR;
  if (mode === 'wake') {
    const self = selfSimilarity(samples.subarray(0, 30 * P.SR));
    if (self != null && self >= SELF_MATCH) return { text: '', duration, self }; // her own voice: never wakes her
    return { text: text(samples.subarray(0, 30 * P.SR)), duration, ...(self != null && { self }) };
  }
  // a full answer waits (up to 20 s, once after a wake) for the emotion model to warm up, not to skip the tone;
  // a live phrase (command) never waits: the first one after the ears slept goes without the tone
  if (!emoLabels && mode !== 'command') await Promise.race([emoReady, new Promise((r) => setTimeout(r, 20000))]);
  const pieces = mode === 'command' && duration <= 30 ? [{ start: 0, samples }] : cut(samples);
  if (!pieces.length) pieces.push({ start: 0, samples: samples.subarray(0, Math.min(samples.length, SEG_MAX * P.SR)) });
  const book = P.createSpeakerBook(Object.fromEntries(Object.entries(speakers()).map(([k, v]) => [k, v.v])));
  // sounds over the whole recording, in 2 s windows (coughs and claps are not speech: VAD drops them)
  const windows = [];
  const W = 2 * P.SR;
  for (let i = 0; i < samples.length; i += W) {
    const a = samples.subarray(i, Math.min(samples.length, i + W));
    if (a.length < P.SR / 2 || P.rms(a) < P.QUIET_RMS) continue;
    const tags = sounds(a);
    windows.push({ start: i / P.SR, end: (i + a.length) / P.SR, tags, events: P.keepEvents(tags) });
  }
  const events = P.mergeEvents(windows);
  const music = P.describeMusic(windows);
  if (mode === 'sounds') { // the words came from captions: only what plays and sounds around
    const d = P.describe({ duration, segments: [], events, music });
    return { text: '', duration, segments: [], events, summary: d.summary, tagged: d.tagged };
  }
  // VAD cuts at short pauses; neighbours are joined back when it's the same voice (a pause mid-phrase),
  // never across a change of speaker (two people with less than a second between them)
  for (const p of pieces) { p.end = p.start + p.samples.length / P.SR; p.emb = p.end - p.start >= 0.5 ? voiceprint(p.samples) : null; }
  const joined = P.joinPieces(pieces, { maxGap: 0.8, maxLen: SEG_MAX }).map((g) => {
    if (g.length === 1) return g[0];
    const a = Math.round(g[0].start * P.SR); const b = Math.round(g[g.length - 1].end * P.SR);
    const s = samples.slice(a, b);
    return { start: g[0].start, end: b / P.SR, samples: s, emb: voiceprint(s) };
  });
  const segments = [];
  const segSamples = [];
  for (const p of joined) {
    const len = p.samples.length / P.SR;
    const emotion = len >= 1 ? emotionOf(p.samples) : Promise.resolve(null); // runs in the other process meanwhile
    const t = text(p.samples);
    const who = p.emb ? book.assign(p.emb, { len }) : null;
    const e = await emotion;
    const end = p.start + len;
    segments.push({
      start: +p.start.toFixed(2), end: +end.toFixed(2), text: t,
      speaker: who?.id || null, speaker_name: who?.name || null, speaker_sim: who?.sim ?? null,
      emotion: e?.clear ? e.label : null, emotion_score: e?.clear ? e.score : null, emotion_raw: e ? { label: e.label, score: e.score } : null,
      events: events.filter((x) => x.start < end && x.end > p.start).map(({ label, score }) => ({ label, score })),
    });
    segSamples.push(p.samples);
  }
  const remap = book.settle(); // second pass: alike voices are one person, a voice heard a moment joins its neighbour
  for (const s of segments) if (s.speaker && !s.speaker_name && remap[s.speaker]) s.speaker = remap[s.speaker];
  // Compute acoustic F0/register timbre per speaker so models get real pitch/gender/delivery signals alongside CAM++
  const bySpkChunks = new Map();
  for (let i = 0; i < segments.length; i++) {
    const id = segments[i].speaker;
    if (!id || !segSamples[i]) continue;
    const arr = bySpkChunks.get(id) || { chunks: [], len: 0, speechSec: 0 };
    if (arr.len < P.SR * 45) { arr.chunks.push(segSamples[i]); arr.len += segSamples[i].length; }
    arr.speechSec += segments[i].end - segments[i].start;
    bySpkChunks.set(id, arr);
  }
  const speakerTimbre = {};
  for (const [id, info] of bySpkChunks) {
    const merged = new Float32Array(info.len);
    let off = 0;
    for (const c of info.chunks) { merged.set(c, off); off += c.length; }
    const tb = P.analyzeVoiceTimbre(merged, { duration, speechSec: info.speechSec });
    if (tb) speakerTimbre[id] = tb;
  }
  const { summary, tagged } = P.describe({ duration, segments: segments.filter((s) => s.text), events, music, speakerTimbre });
  return { text: segments.map((s) => s.text).filter(Boolean).join(' '), duration, segments, events, summary, tagged };
}

let busy = Promise.resolve();
const serial = (fn) => { const r = busy.then(fn, fn); busy = r.catch(() => {}); return r; };

async function form(req) {
  const chunks = []; let size = 0;
  for await (const c of req) { size += c.length; if (size > MAX_BODY) throw Object.assign(new Error('слишком большой файл'), { code: 413 }); chunks.push(c); }
  return new Request('http://ears/', { method: 'POST', headers: { 'content-type': req.headers['content-type'] || '' }, body: Buffer.concat(chunks) }).formData();
}
async function fileSamples(fd) {
  const f = fd.get('file');
  if (!f || typeof f.arrayBuffer !== 'function') throw Object.assign(new Error('нет файла'), { code: 400 });
  return P.readWav(Buffer.from(await f.arrayBuffer()));
}
function send(res, code, body, type = 'application/json; charset=utf-8') {
  res.writeHead(code, { 'content-type': type });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
}

// onnxruntime keeps the arenas a long file grew (1.6 -> 3.9 GB after a 20-minute video, 2026-12-01) and
// never gives them back. So after a heavy file, once idle, the ears restart themselves (~5 s)
// (with the emotion child); index.js brings them back at once (exit code REFRESH_CODE is not a crash).
const HEAVY_SEC = 300;
const REFRESH_IDLE_MS = 90000;
const REFRESH_CODE = 75;
let heavySince = 0;
let refreshTimer = null;
function armRefresh() {
  clearTimeout(refreshTimer);
  if (!heavySince) return;
  refreshTimer = setTimeout(() => {
    console.log('[ears] refresh after a heavy file'); process.exit(REFRESH_CODE); // the emotion child (1.7 GB after 20 min) goes with it
    heavySince = 0;
  }, REFRESH_IDLE_MS);
  refreshTimer.unref?.();
}

const callEmotion = createCallEmotionObserver({
  isCalibrated: () => emoCal?.kind === 'logreg-4',
  isReady: () => Boolean(emoLabels),
  warm: () => { wakeHeavy(); doneHeavy(); },
  infer: emotionOf,
});
const callCam = createCallCam({ voiceprint });
const releasedCallScopes = new Map();
let callCedMini = null;
function callSounds(samples) {
  if (!callCedMini) {
    const dir = path.join(DIR, 'ced-mini');
    callCedMini = new sherpa.AudioTagging({ model: { ced: path.join(dir, 'model.int8.onnx'), numThreads: 2 },
      labels: path.join(dir, 'class_labels_indices.csv'), topK: 12 });
  }
  const stream = callCedMini.createStream();
  stream.acceptWaveform({ samples, sampleRate: P.SR });
  return callCedMini.compute(stream).map((tag) => ({ name: tag.name, prob: tag.prob }));
}
function callScopeWasReleased(scope) {
  const age = Date.now() - (releasedCallScopes.get(scope) || 0);
  return age < 60000;
}

const server = http.createServer(async (req, res) => {
  clearTimeout(refreshTimer); // a new request: not idle
  res.on('finish', armRefresh);
  const url = new URL(req.url, 'http://ears');
  try {
    if (req.method === 'GET' && url.pathname === '/health') return send(res, 200, { ok: true, emotion: Boolean(emoLabels), emotion_calibrated: emoCal?.kind || null, load_ms: loadMs, ced: path.basename(cedDir) });
    if (req.method === 'GET' && /\/models$/.test(url.pathname)) return send(res, 200, { object: 'list', data: [{ id: 'gigaam-multilingual-v2', object: 'model', owned_by: 'local' }] });
    if (req.method === 'POST' && url.pathname === '/v1/call-ears/release') {
      const scope = url.searchParams.get('scope');
      if (!isCallEarScope(scope)) return send(res, 400, { ok: false });
      callCam.release(scope);
      if (releasedCallScopes.size >= 32) releasedCallScopes.delete(releasedCallScopes.keys().next().value);
      releasedCallScopes.set(scope, Date.now());
      return send(res, 200, { ok: true });
    }
    if (req.method === 'POST' && /\/audio\/transcriptions$/.test(url.pathname)) {
      const fd = await form(req);
      const samples = await fileSamples(fd);
      const mode = ['wake', 'command', 'full', 'sounds'].includes(fd.get('mode')) ? fd.get('mode') : 'full';
      if (mode !== 'wake') wakeHeavy();
      let r; try { r = await serial(() => analyze(samples, mode)); } finally { if (mode !== 'wake') doneHeavy(); }
      if (samples.length / P.SR > HEAVY_SEC) heavySince = Date.now();
      armRefresh();
      const fmt = String(fd.get('response_format') || 'json');
      if (fmt === 'text') return send(res, 200, r.text, 'text/plain; charset=utf-8');
      if (fmt === 'verbose_json') return send(res, 200, { task: 'transcribe', language: 'ru', ...r, segments: (r.segments || []).map((s, id) => ({ id, ...s })) });
      // The old host safely ignores call_ears because mode stays "wake".
      const names = mode === 'wake' ? callEarNames(fd.get('call_ears')) : [];
      const scope = fd.get('call_scope');
      const extras = {};
      const voiced = Boolean(String(r.text || '').trim());
      if (names.includes('cam') && voiced && isCallEarScope(scope) && !callScopeWasReleased(scope)) {
        try { extras.cam = { speaker: callCam.label(scope, samples) }; } catch { /* optional */ }
      }
      if (names.includes('ced') && voiced) extras.ced = analyzeCallCed(samples, { sampleRate: P.SR, tagger: callSounds });
      if (names.includes('emotion')) extras.emotion = await callEmotion(samples, { hasSpeech: voiced });
      return send(res, 200, { text: r.text, ears: mode === 'wake' ? undefined : { duration: r.duration, segments: r.segments, events: r.events, summary: r.summary, tagged: r.tagged },
        ...(names.length && { callEars: safeCallExtras(names, extras) }) });
    }
    if (url.pathname === '/v1/speakers') {
      const book = speakers();
      if (req.method === 'GET') return send(res, 200, { speakers: Object.entries(book).map(([name, v]) => ({ name, samples: v.n })) });
      if (req.method === 'DELETE') { delete book[url.searchParams.get('name')]; saveSpeakers(); return send(res, 200, { ok: true }); }
      if (req.method === 'POST') { // teach a voice: name + a clip of that person (a few seconds of speech)
        const fd = await form(req);
        const name = String(fd.get('name') || '').trim().slice(0, 60);
        if (!name) return send(res, 400, { error: 'нужно имя' });
        const samples = await fileSamples(fd);
        if (samples.length < 2 * P.SR) return send(res, 400, { error: 'нужно хотя бы 2 секунды речи' });
        const e = await serial(() => voiceprint(samples));
        const old = book[name];
        book[name] = old ? { v: old.v.map((x, i) => (x * old.n + e[i]) / (old.n + 1)), n: old.n + 1 } : { v: Array.from(e), n: 1 };
        saveSpeakers();
        return send(res, 200, { ok: true, name, samples: book[name].n });
      }
    }
    send(res, 404, { error: 'not found' });
  } catch (err) {
    send(res, err.code >= 400 && err.code < 600 ? err.code : 500, { error: err.message });
  }
});
const loadMs = Date.now() - t0;
server.listen(PORT, '127.0.0.1', () => process.send?.({ ready: true, port: PORT, load_ms: loadMs }));
server.on('error', (err) => { process.send?.({ error: err.message }); process.exit(1); });
process.on('disconnect', () => process.exit(0)); // her main process went away: so do the ears
