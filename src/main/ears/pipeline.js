'use strict';

// Her ears, the parts that need no model: reading a WAV, who is who across a recording, which sounds
// count, which emotion is worth saying, and the summary + tagged transcript that every model reads
// (cloud or local). The models themselves live in ears-host.js; numbers here come from the 2026-12-01
// test (genesis-src/reports/asr-emotion-test-2026-12-01.md).

const SR = 16000;
const SPEAKER_MATCH = 0.5;   // CAM++ cosine: same voice at or above (EER threshold 0.41 on clean audiobooks; a margin for rooms)
const SHORT_PIECE = 2;       // seconds: a piece shorter than this cannot found a new voice on its own…
const SHORT_MATCH = 0.3;     // …unless even its nearest known voice is below this cosine
const MERGE_MATCH = 0.45;    // averaged prints of two "voices" this alike are one person
const TINY_VOICE_SEC = 4;    // a voice heard this little joins its nearest neighbour (cosine ≥ SHORT_MATCH)
const BLIP_VOICE_SEC = 1.5;  // a voice heard less than this in total always joins its nearest neighbour
const EVENT_MIN = 0.6;       // CED probability to keep an unnamed sound (0.35 let frogs, quacks and mantras into a talk, 2026-12-01)
const KNOWN_EVENT_MIN = 0.45; // …and a sound from EVENT_RU (laughter, cough, door…)
const EMOTION_MIN = 0.7;     // emotion2vec is over-confident (1.00 on wrong guesses): only clear ones are said
const QUIET_RMS = 0.005;     // a window this quiet has no sound worth tagging

// Sounds that are just "someone talks" or the room itself: not news.
const NOT_EVENTS = new Set([
  'speech', 'male speech, man speaking', 'female speech, woman speaking', 'child speech, kid speaking',
  'narration, monologue', 'conversation', 'speech synthesizer', 'babbling', 'silence', 'inside, small room',
  'inside, large room or hall', 'inside, public space', 'outside, urban or manmade', 'outside, rural or natural',
  'echo', 'reverberation', 'noise', 'static', 'hum', 'white noise', 'pink noise', 'environmental noise',
]);
const EVENT_RU = {
  laughter: 'смех', snicker: 'смешок', giggle: 'хихиканье', 'chuckle, chortle': 'смешок', 'belly laugh': 'хохот', 'baby laughter': 'детский смех',
  cough: 'кашель', 'throat clearing': 'покашливание', sneeze: 'чих', sniff: 'шмыганье', 'crying, sobbing': 'плач', 'baby cry, infant cry': 'плач младенца',
  whimper: 'всхлип', whispering: 'шёпот', shout: 'крик', yell: 'крик', screaming: 'вопль', 'children shouting': 'детские крики',
  sigh: 'вздох', groan: 'стон', grunt: 'кряхтение', gasp: 'вздох-ах', breathing: 'дыхание', wheeze: 'хрип', snoring: 'храп', pant: 'одышка',
  music: 'музыка', singing: 'пение', song: 'песня', 'musical instrument': 'инструмент', guitar: 'гитара', piano: 'фортепиано', drum: 'барабан',
  clapping: 'хлопки', applause: 'аплодисменты', 'finger snapping': 'щелчок пальцами', cheering: 'возгласы',
  dog: 'собака', bark: 'лай', cat: 'кошка', meow: 'мяу', purr: 'мурлыканье', bird: 'птица',
  knock: 'стук', door: 'дверь', doorbell: 'звонок в дверь', 'ding-dong': 'звонок в дверь', telephone: 'телефон', 'telephone bell ringing': 'звонок телефона',
  ringtone: 'рингтон', alarm: 'тревога', 'alarm clock': 'будильник', siren: 'сирена', buzzer: 'зуммер', beep: 'писк',
  typing: 'печать', 'computer keyboard': 'клавиатура', 'mouse click': 'щелчок мыши', 'walk, footsteps': 'шаги', footsteps: 'шаги',
  'slap, smack': 'шлепок', glass: 'стекло', shatter: 'звон разбитого', 'breaking': 'треск', 'water': 'вода', 'pour': 'льётся', 'drink': 'глоток', 'chewing, mastication': 'жевание',
  television: 'телевизор', radio: 'радио', vehicle: 'транспорт', car: 'машина', engine: 'двигатель', 'traffic noise, roadway noise': 'шум улицы',
  wind: 'ветер', rain: 'дождь', thunder: 'гром', fire: 'огонь', explosion: 'взрыв', gunshot: 'выстрел', 'gunshot, gunfire': 'выстрел',
};
// Music, read from the same CED (AudioSet has ~50 genres, 7 moods, instruments and voices): no extra model.
const MUSIC_GENRES = {
  'pop music': 'поп', 'hip hop music': 'хип-хоп', 'rock music': 'рок', 'heavy metal': 'метал', 'punk rock': 'панк', grunge: 'гранж',
  'progressive rock': 'прог-рок', 'rock and roll': 'рок-н-ролл', 'psychedelic rock': 'психоделик-рок', 'rhythm and blues': 'ритм-н-блюз',
  'soul music': 'соул', reggae: 'регги', country: 'кантри', 'swing music': 'свинг', bluegrass: 'блюграсс', funk: 'фанк', 'folk music': 'фолк',
  'middle eastern music': 'восточная', jazz: 'джаз', disco: 'диско', 'classical music': 'классика', opera: 'опера', 'electronic music': 'электроника',
  'house music': 'хаус', techno: 'техно', dubstep: 'дабстеп', 'drum and bass': 'драм-н-бейс', electronica: 'электроника',
  'electronic dance music': 'EDM', 'ambient music': 'эмбиент', 'trance music': 'транс', 'music of latin america': 'латино', 'salsa music': 'сальса',
  flamenco: 'фламенко', blues: 'блюз', 'music for children': 'детская', 'new-age music': 'нью-эйдж', 'vocal music': 'вокальная', 'a capella': 'а капелла',
  'music of africa': 'африканская', afrobeat: 'афробит', 'christian music': 'христианская', 'gospel music': 'госпел', 'music of asia': 'азиатская',
  'carnatic music': 'карнатская', 'music of bollywood': 'болливуд', ska: 'ска', 'traditional music': 'народная', 'independent music': 'инди',
  'background music': 'фоновая', 'theme music': 'заставка', jingle: 'джингл', soundtrack: 'саундтрек', lullaby: 'колыбельная', 'video game music': 'музыка из игр',
  'christmas music': 'рождественская', 'dance music': 'танцевальная', 'wedding music': 'свадебная',
};
const MUSIC_MOODS = { 'happy music': 'весёлая', 'funny music': 'смешная', 'sad music': 'грустная', 'tender music': 'нежная', 'exciting music': 'драйвовая', 'angry music': 'злая', 'scary music': 'жуткая' };
const MUSIC_PARTS = {
  singing: 'вокал', 'male singing': 'мужской вокал', 'female singing': 'женский вокал', 'child singing': 'детский вокал', choir: 'хор', rapping: 'рэп', beatboxing: 'битбокс',
  guitar: 'гитара', 'electric guitar': 'электрогитара', 'bass guitar': 'бас-гитара', 'acoustic guitar': 'акустическая гитара', 'steel guitar, slide guitar': 'слайд-гитара',
  piano: 'фортепиано', 'electric piano': 'электропиано', 'keyboard (musical)': 'клавишные', synthesizer: 'синтезатор', organ: 'орган', 'hammond organ': 'орган Хаммонда',
  'drum kit': 'ударная установка', drum: 'барабаны', 'drum machine': 'драм-машина', 'snare drum': 'малый барабан', 'bass drum': 'бочка', cymbal: 'тарелки',
  'violin, fiddle': 'скрипка', cello: 'виолончель', 'double bass': 'контрабас', orchestra: 'оркестр', 'string section': 'струнные', harp: 'арфа',
  trumpet: 'труба', saxophone: 'саксофон', trombone: 'тромбон', 'brass instrument': 'духовые', flute: 'флейта', clarinet: 'кларнет', harmonica: 'губная гармошка',
  accordion: 'аккордеон', bagpipes: 'волынка', sitar: 'ситар', banjo: 'банджо', mandolin: 'мандолина', ukulele: 'укулеле', 'scratching (performance technique)': 'скретч',
};
const MUSIC_DETAIL = new Set([...Object.keys(MUSIC_GENRES), ...Object.keys(MUSIC_MOODS), ...Object.keys(MUSIC_PARTS)]);

/** Music in a recording from CED windows ({ start, end, tags: [{ name, prob }] }): where, which genre, mood, what plays. */
function describeMusic(windows, { minSeconds = 4 } = {}) {
  const isMusic = (w) => w.tags.some((t) => (t.name.toLowerCase() === 'music' && t.prob >= 0.3) || (MUSIC_GENRES[t.name.toLowerCase()] && t.prob >= 0.3));
  const mw = windows.filter((w) => w.tags && isMusic(w));
  const seconds = mw.reduce((a, w) => a + (w.end - w.start), 0);
  if (seconds < minSeconds) return null;
  const mean = new Map();
  for (const w of mw) for (const t of w.tags) { const k = t.name.toLowerCase(); mean.set(k, (mean.get(k) || 0) + t.prob / mw.length); }
  const pick = (dict, min, n) => [...mean].filter(([k, v]) => dict[k] && v >= min).sort((a, b) => b[1] - a[1]).slice(0, n)
    .map(([k, v]) => ({ label: dict[k], score: +v.toFixed(2) }));
  const spans = [];
  for (const w of mw) { const l = spans.at(-1); if (l && w.start - l.end <= 0.01) l.end = w.end; else spans.push({ start: w.start, end: w.end }); }
  return { seconds: +seconds.toFixed(1), spans, genres: pick(MUSIC_GENRES, 0.06, 3), moods: pick(MUSIC_MOODS, 0.05, 2), parts: pick(MUSIC_PARTS, 0.08, 4) };
}

const EMOTION_RU = { angry: 'злость', disgusted: 'отвращение', fearful: 'страх', happy: 'радость', neutral: 'нейтрально', other: 'нейтрально', sad: 'грусть', surprised: 'удивление' };

/** 16 kHz mono Float32Array from WAV bytes (PCM 16/24/32-bit or float32, any rate, any channels). */
function readWav(buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  if (b.toString('ascii', 0, 4) !== 'RIFF' || b.toString('ascii', 8, 12) !== 'WAVE') throw new Error('не WAV');
  let fmt = null; let data = null;
  for (let p = 12; p + 8 <= b.length;) {
    const id = b.toString('ascii', p, p + 4); const size = b.readUInt32LE(p + 4); const body = p + 8;
    if (id === 'fmt ') {
      const tag = b.readUInt16LE(body); // 0xfffe: the real format code sits in the sub-format GUID
      fmt = { format: tag === 0xfffe && size >= 26 ? b.readUInt16LE(body + 24) : tag, channels: b.readUInt16LE(body + 2), rate: b.readUInt32LE(body + 4), bits: b.readUInt16LE(body + 14) };
    }
    if (id === 'data') data = b.subarray(body, Math.min(b.length, body + size));
    p = body + size + (size % 2);
  }
  if (!fmt || !data) throw new Error('в WAV нет звука');
  const { channels, rate, bits } = fmt; const isFloat = fmt.format === 3;
  const step = bits / 8; const frames = Math.floor(data.length / (step * channels));
  const mono = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    let sum = 0;
    for (let c = 0; c < channels; c++) {
      const o = (i * channels + c) * step;
      if (isFloat) sum += data.readFloatLE(o);
      else if (bits === 16) sum += data.readInt16LE(o) / 32768;
      else if (bits === 24) sum += data.readIntLE(o, 3) / 8388608;
      else if (bits === 32) sum += data.readInt32LE(o) / 2147483648;
      else if (bits === 8) sum += (data.readUInt8(o) - 128) / 128;
    }
    mono[i] = sum / channels;
  }
  return rate === SR ? mono : resample(mono, rate, SR);
}

function resample(x, from, to) {
  const n = Math.floor(x.length * to / from); const y = new Float32Array(n); const r = from / to;
  for (let i = 0; i < n; i++) { const t = i * r; const j = Math.floor(t); const f = t - j; y[i] = (x[j] || 0) * (1 - f) + (x[j + 1] ?? x[j] ?? 0) * f; }
  return y;
}

const rms = (a) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * a[i]; return Math.sqrt(s / Math.max(1, a.length)); };
const norm = (v) => { let s = 0; for (const x of v) s += x * x; s = Math.sqrt(s) || 1; return Float32Array.from(v, (x) => x / s); };
const cos = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };

/**
 * Lightweight acoustic voice timbre estimator (F0 pitch + register + delivery) on 16 kHz mono Float32Array.
 * Gives models real pitch/register facts alongside CAM++ speaker clustering (which only tracks identity).
 */
function analyzeVoiceTimbre(samples, { duration = 0, speechSec = 0 } = {}) {
  if (!samples || samples.length < SR * 0.4) return null;
  const step = Math.floor(SR * 0.02); // 20 ms hop
  const win = Math.floor(SR * 0.04);  // 40 ms window
  const minLag = Math.floor(SR / 350); // 350 Hz upper bound
  const maxLag = Math.floor(SR / 70);  // 70 Hz lower bound
  // Cap work to first 45 s of speaker audio so long podcasts stay instant (<15 ms)
  const limit = Math.min(samples.length, SR * 45);
  const f0s = [];
  for (let i = 0; i <= limit - win; i += step) {
    let mean = 0;
    for (let j = 0; j < win; j++) mean += samples[i + j];
    mean /= win;
    let sum2 = 0;
    for (let j = 0; j < win; j++) { const v = samples[i + j] - mean; sum2 += v * v; }
    if (Math.sqrt(sum2 / win) < 0.02) continue;
    let bestK = -1; let bestR = 0;
    for (let lag = minLag; lag < maxLag; lag++) {
      let c = 0;
      for (let j = 0; j < win - lag; j++) c += (samples[i + j] - mean) * (samples[i + j + lag] - mean);
      const r = c / sum2;
      if (r > bestR) { bestR = r; bestK = lag; }
    }
    if (bestR > 0.45 && bestK > 0) f0s.push(SR / bestK);
  }
  if (f0s.length < 5) return null;
  f0s.sort((a, b) => a - b);
  const med = f0s[Math.floor(f0s.length / 2)];
  const p10 = f0s[Math.floor(f0s.length * 0.1)];
  const p90 = f0s[Math.floor(f0s.length * 0.9)];
  const mean = f0s.reduce((a, b) => a + b, 0) / f0s.length;
  const std = Math.sqrt(f0s.reduce((a, b) => a + (b - mean) ** 2, 0) / f0s.length);
  const register = med < 145 ? 'низкий (мужской)' : med <= 175 ? 'средний (мужской/низкий женский)' : 'высокий (женский)';
  const ratio = duration > 0 && speechSec > 0 ? speechSec / duration : 0;
  const delivery = ratio >= 0.88 && duration >= 10 && std < 45
    ? 'ровная плотная подача (возможно диктор/TTS)'
    : std > 55 ? 'выразительная интонация' : 'ровная подача';
  return {
    f0MedianHz: +med.toFixed(1),
    f0RangeHz: [+p10.toFixed(1), +p90.toFixed(1)],
    f0StdHz: +std.toFixed(1),
    register,
    delivery,
    voicedFrames: f0s.length,
  };
}

/** Who is who: enrolled voices by name, the rest numbered in order of appearance ("Голос 1", …). */
function createSpeakerBook(enrolled = {}) {
  const named = Object.entries(enrolled).map(([name, v]) => ({ name, v: norm(v) }));
  const anon = [];
  const absorb = (s, e, len) => { // a running mean keeps the voice stable over a long recording
    for (let i = 0; i < e.length; i++) s.v[i] = (s.v[i] * s.n + e[i]) / (s.n + 1);
    s.v = norm(s.v); s.n++; s.dur += len;
  };
  return {
    /** len: the piece's seconds. A short piece ("ok", "yeah") carries too little voice to found a new
     * speaker: it goes to the nearest known voice unless it is clearly someone else (2026-12-01: a
     * 20-minute talk of 3 people came out as 10 voices). */
    assign(embedding, { len = 3 } = {}) {
      const e = norm(embedding);
      let best = null;
      for (const s of named) { const c = cos(s.v, e); if (c >= SPEAKER_MATCH && (!best || c > best.c)) best = { id: s.name, name: s.name, c }; }
      if (best) return { id: best.id, name: best.name, sim: +best.c.toFixed(2) };
      let near = null;
      for (const s of anon) { const c = cos(s.v, e); if (!near || c > near.c) near = { s, c }; }
      if (near && (near.c >= SPEAKER_MATCH || (len < SHORT_PIECE && near.c >= SHORT_MATCH))) {
        absorb(near.s, e, len);
        return { id: near.s.id, name: null, sim: +near.c.toFixed(2) };
      }
      const id = `Голос ${anon.length + 1}`; anon.push({ id, v: e, n: 1, dur: len });
      return { id, name: null, sim: 1 };
    },
    /** After the whole recording: voices whose averaged prints turned out alike are one person, and a
     * voice heard for only a moment joins its nearest neighbour. Returns old id -> final id ("Голос N"
     * renumbered in order of appearance); named voices stay as they are. */
    settle() {
      const parent = new Map(anon.map((s) => [s.id, s]));
      const root = (s) => { while (parent.get(s.id) !== s) s = parent.get(s.id); return s; };
      for (let changed = true; changed;) {
        changed = false;
        const live = anon.filter((s) => root(s) === s);
        let pair = null;
        for (let i = 0; i < live.length; i++) for (let j = i + 1; j < live.length; j++) {
          const c = cos(live[i].v, live[j].v);
          const tiny = Math.min(live[i].dur, live[j].dur) < TINY_VOICE_SEC;
          const blip = Math.min(live[i].dur, live[j].dur) < BLIP_VOICE_SEC; // under 1.5 s in all: too little voice to be anyone new
          if ((c >= MERGE_MATCH || (tiny && c >= SHORT_MATCH) || blip) && (!pair || c > pair.c)) pair = { a: live[i], b: live[j], c };
        }
        if (pair) {
          const [keep, gone] = pair.a.dur >= pair.b.dur ? [pair.a, pair.b] : [pair.b, pair.a];
          const n = keep.n + gone.n;
          for (let k = 0; k < keep.v.length; k++) keep.v[k] = (keep.v[k] * keep.n + gone.v[k] * gone.n) / n;
          keep.v = norm(keep.v); keep.n = n; keep.dur += gone.dur;
          parent.set(gone.id, keep); changed = true;
        }
      }
      const order = []; const map = {};
      for (const s of anon) { const r = root(s); if (!order.includes(r)) order.push(r); }
      for (const s of anon) map[s.id] = `Голос ${order.indexOf(root(s)) + 1}`;
      return map;
    },
  };
}

/** Neighbouring speech pieces -> groups to transcribe as one: joined when the pause is short, the voice is
 * the same (or a piece is too short to tell) and the whole stays under maxLen seconds. Pieces: { start, end, emb }. */
function joinPieces(pieces, { maxGap = 0.8, maxLen = 25 } = {}) {
  const groups = [];
  for (const p of pieces) {
    const g = groups.at(-1); const last = g?.at(-1);
    const same = last && (!last.emb || !p.emb || cos(norm(last.emb), norm(p.emb)) >= SPEAKER_MATCH);
    if (g && p.start - last.end <= maxGap && same && p.end - g[0].start <= maxLen) g.push(p);
    else groups.push([p]);
  }
  return groups;
}

/** CED top-k for a window -> the sounds worth naming. */
function keepEvents(tags, min = EVENT_MIN) {
  return (tags || [])
    // sounds we know and name (laughter, cough, door…) count from KNOWN_EVENT_MIN; the rest of AudioSet's
    // 527 classes only when CED is sure (a frog or a mantra at 0.4 in a talk is noise)
    .filter((t) => t.prob >= (EVENT_RU[String(t.name).toLowerCase()] ? Math.min(min, KNOWN_EVENT_MIN) : min)
      && !NOT_EVENTS.has(String(t.name).toLowerCase()) && !MUSIC_DETAIL.has(String(t.name).toLowerCase()))
    .map((t) => ({ label: EVENT_RU[String(t.name).toLowerCase()] || String(t.name).toLowerCase(), en: t.name, score: +t.prob.toFixed(2) }));
}

/** Window-by-window events -> intervals: the same sound in neighbouring windows is one event. */
function mergeEvents(windows) {
  const out = [];
  for (const w of windows) {
    for (const e of w.events) {
      const last = out.findLast((o) => o.label === e.label);
      if (last && w.start - last.end <= 0.01) { last.end = w.end; last.score = Math.max(last.score, e.score); }
      else out.push({ start: w.start, end: w.end, label: e.label, en: e.en, score: e.score });
    }
  }
  return out.sort((a, b) => a.start - b.start);
}

/** emotion2vec logits (9: angry … surprised, <unk>) -> { label, score } or null when it isn't clear. */
function readEmotion(logits, labels, calibration = null) {
  // emotion2vec is sure of itself on everything (median 0.999) and reads Russian speech its own way: on the
  // 2026-12-01 test half it named an emotion right 28 % of the time and saw one in 43 % of neutral clips.
  // calibration.json (a small 8 -> 4 logistic regression fitted on Russian RESD + Dusha) brings that to
  // 64 % right and 13 % false alarms; it is used whenever it sits next to the model.
  if (calibration?.kind === 'logreg-4') return readCalibrated(logits, labels, calibration);
  const keep = labels.map((l, i) => (/<unk>|unuse/i.test(l) ? -1 : i)).filter((i) => i >= 0);
  const m = Math.max(...keep.map((i) => logits[i]));
  const ex = keep.map((i) => Math.exp(logits[i] - m)); const z = ex.reduce((a, b) => a + b, 0);
  let bi = 0; keep.forEach((_, k) => { if (ex[k] > ex[bi]) bi = k; });
  const key = String(labels[keep[bi]]).split('/').pop().trim().toLowerCase();
  const score = ex[bi] / z;
  return { label: EMOTION_RU[key] || key, key, score: +score.toFixed(2), clear: score >= EMOTION_MIN && !['neutral', 'other'].includes(key) };
}

function readCalibrated(logits, labels, cal) {
  const keys = labels.map((l) => String(l).split('/').pop().trim().toLowerCase());
  const x = cal.inputs.map((k, j) => (logits[keys.indexOf(k)] - cal.mean[j]) / cal.std[j]);
  const z = cal.classes.map((_, c) => cal.b[c] + x.reduce((s, v, j) => s + v * cal.W[j][c], 0));
  const m = Math.max(...z); const ex = z.map((v) => Math.exp(v - m)); const sum = ex.reduce((a, b) => a + b, 0);
  let bi = 0; ex.forEach((v, i) => { if (v > ex[bi]) bi = i; });
  const key = cal.classes[bi]; const score = ex[bi] / sum;
  return { label: EMOTION_RU[key] || key, key, score: +score.toFixed(2), clear: key !== 'neutral' && score >= cal.threshold };
}

const clock = (t) => `${String(Math.floor(t / 60)).padStart(2, '0')}:${(t % 60).toFixed(1).padStart(4, '0')}`;
const secs = (t) => (t >= 60 ? `${Math.floor(t / 60)} мин ${String(Math.round(t % 60)).padStart(2, '0')} с` : `${Math.round(t)} с`);

/** Segments + events -> summary numbers and the tagged text every model reads. Counting is done here, not by a model. */
function describe({ duration, segments, events, music = null, speakerTimbre = null }) {
  const bySpeaker = new Map();
  for (const s of segments) {
    if (!s.speaker) continue;
    const x = bySpeaker.get(s.speaker) || { id: s.speaker, named: Boolean(s.speaker_name), seconds: 0, lines: 0 };
    x.seconds += s.end - s.start; x.lines += 1; bySpeaker.set(s.speaker, x);
  }
  const speakers = [...bySpeaker.values()].sort((a, b) => b.seconds - a.seconds).map((x) => {
    const timbre = speakerTimbre?.[x.id] || null;
    return { ...x, seconds: +x.seconds.toFixed(1), ...(timbre && { timbre }) };
  });
  const counts = {};
  for (const e of events) counts[e.label] = (counts[e.label] || 0) + 1;
  const emotions = segments.filter((s) => s.emotion).map((s) => ({ at: s.start, speaker: s.speaker, emotion: s.emotion, score: s.emotion_score }));
  const speech = segments.reduce((a, s) => a + (s.end - s.start), 0);
  const summary = { duration: +duration.toFixed(1), speech: +speech.toFixed(1), speakers, events: counts, emotions, music };

  const head = [`Сводка: ${secs(duration)}, речь ${secs(speech)}.`];
  if (speakers.length) {
    const fmtSpk = (s) => {
      const base = `${s.id} ${secs(s.seconds)}, реплик ${s.lines}`;
      if (!s.timbre) return base;
      const t = s.timbre;
      return `${base} [${t.register}, F0 ~${Math.round(t.f0MedianHz)} Гц (${Math.round(t.f0RangeHz[0])}–${Math.round(t.f0RangeHz[1])}), ${t.delivery}]`;
    };
    head.push(`Голоса (${speakers.length}): ${speakers.map(fmtSpk).join('; ')}.`);
  }
  if (Object.keys(counts).length) head.push(`Звуки: ${Object.entries(counts).map(([k, n]) => (n > 1 ? `${k} ×${n}` : k)).join(', ')}.`);
  if (music) {
    const where = music.spans.slice(0, 4).map((x) => `${clock(x.start)}–${clock(x.end)}`).join(', ') + (music.spans.length > 4 ? ', …' : '');
    const bits = [music.genres.length && music.genres.map((g) => `${g.label} ${g.score.toFixed(2)}`).join(', '),
      music.moods.length && `настроение: ${music.moods.map((m) => m.label).join(', ')}`,
      music.parts.length && `слышно: ${music.parts.map((p) => p.label).join(', ')}`].filter(Boolean);
    head.push(`Музыка: ${secs(music.seconds)} (${where})${bits.length ? ` — ${bits.join('; ')}` : ''}.`);
  }
  if (emotions.length) head.push(`Эмоции: ${emotions.map((e) => `${e.emotion} (${e.speaker}, ${clock(e.at)})`).join(', ')}.`);
  const rows = [
    ...segments.map((s) => ({ at: s.start, line: `[${clock(s.start)}–${clock(s.end)}] ${s.speaker || '—'}${tagsOf(s)}: ${s.text || '—'}` })),
    ...events.filter((e) => !segments.some((s) => e.start < s.end && e.end > s.start))
      .map((e) => ({ at: e.start, line: `[${clock(e.start)}–${clock(e.end)}] — (звук: ${e.label} ${e.score.toFixed(2)})` })),
  ].sort((a, b) => a.at - b.at).map((r) => r.line);
  return { summary, tagged: [...head, '', ...rows].join('\n') };
}
function tagsOf(s) {
  const t = [];
  if (s.emotion) t.push(`${s.emotion} ${s.emotion_score.toFixed(2)}`);
  for (const e of s.events || []) t.push(`звук: ${e.label} ${e.score.toFixed(2)}`);
  return t.length ? ` (${t.join('; ')})` : '';
}

module.exports = { SR, QUIET_RMS, readWav, resample, rms, analyzeVoiceTimbre, createSpeakerBook, joinPieces, keepEvents, describeMusic, mergeEvents, readEmotion, describe, clock, EVENT_RU, EMOTION_RU };
