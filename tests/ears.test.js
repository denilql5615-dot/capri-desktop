'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const P = require('../src/main/ears/pipeline');
const speech = require('../src/main/speech');

function wav16(samples, rate = 16000, channels = 1) {
  const data = Buffer.alloc(samples.length * 2);
  samples.forEach((x, i) => data.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(x * 32767))), i * 2));
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + data.length, 4); h.write('WAVE', 8); h.write('fmt ', 12);
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(channels, 22); h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * channels * 2, 28); h.writeUInt16LE(channels * 2, 32); h.writeUInt16LE(16, 34);
  h.write('data', 36); h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}

test('readWav: 16 kHz mono as is, 44.1 kHz stereo down to 16 kHz mono', () => {
  const a = P.readWav(wav16([0, 0.5, -0.5, 1]));
  assert.strictEqual(a.length, 4);
  assert.ok(Math.abs(a[1] - 0.5) < 1e-3);
  const st = P.readWav(wav16(new Array(44100 * 2).fill(0.25), 44100, 2)); // 1 s of stereo
  assert.ok(Math.abs(st.length - 16000) <= 1);
  assert.ok(Math.abs(st[100] - 0.25) < 1e-3);
  assert.throws(() => P.readWav(Buffer.from('not a wav at all')), /WAV/);
});

test('speaker book: enrolled names win, the rest numbered by first appearance, same voice keeps its number', () => {
  const book = P.createSpeakerBook({ Данъял: [1, 0, 0] });
  assert.deepStrictEqual(book.assign([0.9, 0.1, 0]).id, 'Данъял');
  assert.strictEqual(book.assign([0, 1, 0]).id, 'Голос 1');
  assert.strictEqual(book.assign([0, 0, 1]).id, 'Голос 2');
  assert.strictEqual(book.assign([0.05, 0.95, 0]).id, 'Голос 1');
  assert.strictEqual(book.assign([0, 1, 0]).name, null);
});

test('joinPieces: a pause mid-phrase is joined, a change of voice or a long pause is not', () => {
  const a = [1, 0]; const b = [0, 1];
  const groups = P.joinPieces([
    { start: 0, end: 2, emb: a }, { start: 2.5, end: 4, emb: a }, // same voice, 0.5 s pause: one
    { start: 4.6, end: 6, emb: b },                              // other voice right after: apart
    { start: 8, end: 9, emb: b },                                // 2 s later: apart
    { start: 9.3, end: 9.5, emb: null },                         // too short to tell: joins
  ], { maxGap: 0.8, maxLen: 25 });
  assert.deepStrictEqual(groups.map((g) => g.length), [2, 1, 2]);
  assert.strictEqual(P.joinPieces([{ start: 0, end: 20, emb: a }, { start: 20.2, end: 30, emb: a }], { maxLen: 25 }).length, 2);
});

test('events: speech and room tones dropped, names in Russian, neighbouring windows merged', () => {
  const kept = P.keepEvents([{ name: 'Speech', prob: 0.9 }, { name: 'Laughter', prob: 0.6 }, { name: 'Cough', prob: 0.2 }, { name: 'Inside, small room', prob: 0.5 }]);
  assert.deepStrictEqual(kept.map((e) => e.label), ['смех']);
  const merged = P.mergeEvents([
    { start: 0, end: 2, events: [{ label: 'смех', en: 'Laughter', score: 0.5 }] },
    { start: 2, end: 4, events: [{ label: 'смех', en: 'Laughter', score: 0.7 }] },
    { start: 6, end: 8, events: [{ label: 'смех', en: 'Laughter', score: 0.4 }] },
  ]);
  assert.deepStrictEqual(merged.map((e) => [e.start, e.end, e.score]), [[0, 4, 0.7], [6, 8, 0.4]]);
});

test('readEmotion: <unk> ignored, only a clear non-neutral emotion counts', () => {
  const labels = ['生气/angry', '厌恶/disgusted', '恐惧/fearful', '开心/happy', '中立/neutral', '其他/other', '难过/sad', '吃惊/surprised', '<unk>'];
  const angry = P.readEmotion([5, 0, 0, 0, 0, 0, 0, 0, 99], labels);
  assert.strictEqual(angry.label, 'злость'); assert.ok(angry.clear);
  assert.strictEqual(P.readEmotion([0, 0, 0, 0, 5, 0, 0, 0, 0], labels).clear, false); // neutral
  assert.strictEqual(P.readEmotion([1, 0.9, 0.8, 1, 0.9, 0.8, 1, 0.9, 0], labels).clear, false); // unsure
});

test('music: genre, mood and instruments read from CED windows; they stay out of the sound list', () => {
  const w = (start, tags) => ({ start, end: start + 2, tags: tags.map(([name, prob]) => ({ name, prob })) });
  const m = P.describeMusic([
    w(0, [['Speech', 0.9]]),
    w(2, [['Music', 0.8], ['Heavy metal', 0.5], ['Electric guitar', 0.4], ['Angry music', 0.2]]),
    w(4, [['Music', 0.7], ['Heavy metal', 0.3], ['Punk rock', 0.2], ['Electric guitar', 0.3]]),
  ]);
  assert.deepStrictEqual(m.spans, [{ start: 2, end: 6 }]);
  assert.strictEqual(m.genres[0].label, 'метал');
  assert.strictEqual(m.moods[0].label, 'злая');
  assert.ok(m.parts.some((p) => p.label === 'электрогитара'));
  assert.strictEqual(P.describeMusic([w(0, [['Music', 0.9]])]), null); // 2 s of music is not a song
  assert.deepStrictEqual(P.keepEvents([{ name: 'Music', prob: 0.8 }, { name: 'Heavy metal', prob: 0.5 }]).map((e) => e.label), ['музыка']);
  const { tagged } = P.describe({ duration: 6, segments: [], events: [], music: m });
  assert.match(tagged, /Музыка: 4 с \(00:02\.0–00:06\.0\) — метал/);
});

test('readEmotion with calibration: the Russian head decides, neutral never counts as an emotion', () => {
  const labels = ['生气/angry', '厌恶/disgusted', '恐惧/fearful', '开心/happy', '中立/neutral', '其他/other', '难过/sad', '吃惊/surprised', '<unk>'];
  const inputs = ['angry', 'disgusted', 'fearful', 'happy', 'neutral', 'other', 'sad', 'surprised'];
  const W = inputs.map((k) => ['angry', 'sad', 'neutral', 'happy'].map((c) => (c === k ? 3 : 0))); // each class follows its own logit
  const cal = { kind: 'logreg-4', classes: ['angry', 'sad', 'neutral', 'happy'], inputs, mean: inputs.map(() => 0), std: inputs.map(() => 1), W, b: [0, 0, 0, 0], threshold: 0.6 };
  const sad = P.readEmotion([0, 0, 0, 0, 0, 0, 2, 0, 50], labels, cal);
  assert.deepStrictEqual([sad.label, sad.clear], ['грусть', true]);
  assert.strictEqual(P.readEmotion([0, 0, 0, 0, 3, 0, 0, 0, 0], labels, cal).clear, false);
  assert.strictEqual(P.readEmotion([0.1, 0, 0, 0.1, 0.1, 0, 0.1, 0, 0], labels, cal).clear, false); // unsure: under the threshold
});

test('describe: counts are made here, and the tagged text has a summary on top', () => {
  const { summary, tagged } = P.describe({
    duration: 70,
    segments: [
      { start: 1, end: 5, speaker: 'Данъял', speaker_name: 'Данъял', text: 'Перезапусти Ollama', emotion: 'злость', emotion_score: 0.9, events: [] },
      { start: 6, end: 8, speaker: 'Голос 1', text: 'Ладно', emotion: null, events: [{ label: 'смех', score: 0.6 }] },
      { start: 9, end: 12, speaker: 'Данъял', speaker_name: 'Данъял', text: 'Спасибо', emotion: null, events: [] },
    ],
    events: [{ start: 6, end: 8, label: 'смех', score: 0.6 }, { start: 40, end: 42, label: 'кашель', score: 0.5 }],
  });
  assert.deepStrictEqual(summary.speakers.map((s) => [s.id, s.seconds, s.lines]), [['Данъял', 7, 2], ['Голос 1', 2, 1]]);
  assert.deepStrictEqual(summary.events, { смех: 1, кашель: 1 });
  assert.match(tagged, /^Сводка: 1 мин 10 с, речь 9 с\./);
  assert.match(tagged, /\[00:01\.0–00:05\.0\] Данъял \(злость 0\.90\): Перезапусти Ollama/);
  assert.match(tagged, /\[00:40\.0–00:42\.0\] — \(звук: кашель 0\.50\)/); // a sound with nobody talking gets its own line
});

test('config: the ears are the default engine and point at the real model folder', () => {
  const { DEFAULTS } = require('../src/main/config');
  const ears = require('../src/main/ears');
  assert.strictEqual(DEFAULTS.voice.sttEngine, 'ears');
  assert.strictEqual(DEFAULTS.voice.earsDir, ears.DEFAULT_DIR); // a lost backslash once made it "D:Caprimodelsears"
  assert.strictEqual(DEFAULTS.voice.earsPort, ears.DEFAULT_PORT);
});

test('speech: her ears by default, Whisper only when picked', () => {
  assert.strictEqual(speech.usesEars({}), true);
  assert.strictEqual(speech.usesEars({ sttEngine: 'whisper' }), false);
  assert.strictEqual(speech.sttBase({}), 'http://127.0.0.1:8766');
  assert.strictEqual(speech.sttBase({ sttEngine: 'whisper', sttUrl: 'http://127.0.0.1:8765/v1' }), 'http://127.0.0.1:8765');
  assert.match(speech.sttError(new Error('ears: нет моделей'), {}), /Уши Альтаир не запустились/);
});

test('parseWake hears her new name, as speech-to-text spells it', async () => {
  const { parseWake } = await import(pathToFileURL(path.join(__dirname, '..', 'src', 'renderer', 'js', 'listen.js')).href);
  assert.deepStrictEqual(parseWake('Альтаир, открой Penpot'), { rest: 'открой Penpot' });
  assert.deepStrictEqual(parseWake('хей, Альта, который час'), { rest: 'который час' });
  assert.deepStrictEqual(parseWake('Altayir, открой PenPad'), { rest: 'открой PenPad' });
  assert.deepStrictEqual(parseWake('Altayer, открой PenPod'), { rest: 'открой PenPod' });
  assert.deepStrictEqual(parseWake('Капри, привет'), { rest: 'привет' });
  assert.strictEqual(parseWake('алтарь в церкви'), null);
  assert.strictEqual(parseWake('я сказал Альтаир'), null);
});

// The real ears, when the models are on this PC: a Russian phrase in, its text out, voices and sounds.
const MODELS = 'D:\\Capri\\models\\ears';
const CLIP = 'D:\\Capri\\services\\asr-bench\\data\\golos_crowd\\0.wav';
test('ears host: real models hear a phrase', { skip: !(fs.existsSync(MODELS) && fs.existsSync(CLIP)) && 'ear models not on this PC', timeout: 120000 }, async () => {
  const ears = require('../src/main/ears');
  const voice = { earsPort: 18766 };
  try {
    assert.ok(await ears.ensure(voice), ears.status().error);
    const fd = new FormData();
    fd.append('file', new Blob([fs.readFileSync(CLIP)], { type: 'audio/wav' }), 'a.wav');
    fd.append('mode', 'command');
    const r = await (await fetch('http://127.0.0.1:18766/v1/audio/transcriptions', { method: 'POST', body: fd })).json();
    assert.match(r.text, /тенге/i);
    assert.ok(r.ears.segments[0].speaker);
    assert.match(r.ears.tagged, /^Сводка:/);
  } finally {
    ears.stop();
  }
});

test('speaker book: short pieces join a known voice, settle merges alike and momentary voices', () => {
  const book = P.createSpeakerBook();
  const a = book.assign([1, 0, 0], { len: 10 });
  const b = book.assign([0, 1, 0], { len: 10 });
  assert.notStrictEqual(a.id, b.id);
  // a 1-second "yeah" leaning towards voice 1 does not found voice 3
  assert.strictEqual(book.assign([0.6, 0.4, 0.69], { len: 1 }).id, a.id);
  // a long piece unlike anyone is a new voice; a momentary one near voice 2 merges into it at the end
  const c = book.assign([0, 0, 1], { len: 10 });
  const d = book.assign([0.3, 0.4, -0.87], { len: 2.5 });
  assert.strictEqual(new Set([a.id, b.id, c.id, d.id]).size, 4);
  const map = book.settle();
  assert.strictEqual(map[d.id], map[b.id]);
  assert.deepStrictEqual([map[a.id], map[b.id], map[c.id]], ['Голос 1', 'Голос 2', 'Голос 3']);
});

test('keepEvents: named sounds from 0.45, unnamed AudioSet classes only when sure', () => {
  const kept = P.keepEvents([{ name: 'Laughter', prob: 0.5 }, { name: 'Frog', prob: 0.4 }, { name: 'Mantra', prob: 0.49 }, { name: 'Groan', prob: 0.84 }, { name: 'Tambourine', prob: 0.61 }]);
  assert.deepStrictEqual(kept.map((e) => e.en), ['Laughter', 'Groan', 'Tambourine']);
});
