'use strict';

const test = require('node:test');
const assert = require('node:assert');
const voice = require('../src/main/voice');

test('framesFor gives a sentence room but never runs past the model limit', () => {
  const short = voice.framesFor('Да.');
  const long = voice.framesFor('слово '.repeat(200));
  assert.ok(short >= 30 && short < 100, `short ${short}`);
  assert.strictEqual(long, 512);
  assert.ok(voice.framesFor('Слушай, это уже третья чашка кофе за вечер. Я не осуждаю. Почти.') >= 12.5 * 6, 'room for ~6 s of speech');
});

test('missing names every absent file; status before start', () => {
  const gone = voice.missing({ qwBin: 'Z:/no', qwModelsDir: 'Z:/no', ttsRef: 'Z:/no/ref.wav' });
  assert.strictEqual(gone.length, 5); // tts-server, qwen-codec, talker, codec, reference
  assert.strictEqual(voice.status().running, false);
});

test('her reference path keeps its backslashes', () => {
  assert.strictEqual(voice.DEFAULTS.ttsRef, String.raw`D:\Capri\models\voice\altair_ref.wav`);
});

test('her voice is always on the Radeon 780M', () => {
  assert.strictEqual(voice.usesIgpu({}), true);
  assert.strictEqual(voice.engine({}), 'qwentts');
});

test('qwentts: the RTX hidden, a short KV cache, sampling picked by ear', () => {
  const qw = require('../src/main/voice/qwentts');
  assert.strictEqual(qw.missing({ qwBin: 'Z:/no', qwModelsDir: 'Z:/no' }).length, 4);
  assert.strictEqual(qw.engineEnv({}).QWENTTS_MAX_SEQ, '1536');
  // the RTX is never visible to it; the Radeon becomes its Vulkan0
  assert.strictEqual(qw.engineEnv({}).GGML_VK_VISIBLE_DEVICES, '1');
  const args = qw.serverArgs({}, 8767);
  assert.deepStrictEqual(args.slice(args.indexOf('--device'), args.indexOf('--device') + 2), ['--device', 'Vulkan0']);
  assert.ok(args.includes('8767'));
  // Danyal's pick by ear: temperature 0.4 / 0.5, the frame cap passed on
  const body = qw.speechBody({}, { input: 'Привет.', name: 'warm', seed: 3, maxFrames: 120 });
  assert.deepStrictEqual([body.voice, body.temperature, body.subtalker_temperature, body.max_new_tokens, body.response_format], ['warm', 0.4, 0.5, 120, 'wav']);
});

test('qwentts latents: cached once per reference, encoded again only when the WAV changes', async () => {
  const qw = require('../src/main/voice/qwentts');
  const os = require('node:os');
  const fsx = require('node:fs');
  const pathx = require('node:path');
  const dir = fsx.mkdtempSync(pathx.join(os.tmpdir(), 'qwcache-'));
  const wav = pathx.join(dir, 'warm.wav');
  fsx.writeFileSync(wav, Buffer.alloc(100));
  fsx.writeFileSync(pathx.join(dir, 'warm.txt'), 'текст эталона');
  const cache = pathx.join(dir, 'cache');
  fsx.mkdirSync(cache);
  for (const ext of ['spk', 'rvq']) fsx.writeFileSync(pathx.join(cache, `warm.${ext}`), 'x');
  fsx.writeFileSync(pathx.join(cache, 'warm.sig'), qw.signature(fsx.statSync(wav)));
  const lat = await qw.latents({ qwCacheDir: cache, qwBin: 'Z:/no' }, 'warm', wav);
  assert.deepStrictEqual([lat.name, lat.text, pathx.basename(lat.spk)], ['warm', 'текст эталона', 'warm.spk']);
  // a changed reference needs the encoder again (missing here, so it fails instead of using stale latents)
  fsx.writeFileSync(wav, Buffer.alloc(200));
  await assert.rejects(qw.latents({ qwCacheDir: cache, qwBin: 'Z:/no' }, 'warm', wav), /не закодировался/);
  fsx.rmSync(dir, { recursive: true, force: true });
});

test('speech.usesOwnVoice: her own voice unless VoiceStudio is picked', () => {
  const speech = require('../src/main/speech');
  assert.strictEqual(speech.usesOwnVoice({}), true);
  assert.strictEqual(speech.usesOwnVoice({ ttsEngine: 'altair' }), true);
  assert.strictEqual(speech.usesOwnVoice({ ttsEngine: 'voicestudio' }), false);
});

test('forSpeech: numbers, dates, units, times and code are said, not spelled', () => {
  const { forSpeech, cardinal, ordinal } = require('../src/main/voice/normalize');
  assert.strictEqual(cardinal(0), 'ноль');
  assert.strictEqual(cardinal(1000), 'тысяча');
  assert.strictEqual(cardinal(2), 'два');
  assert.strictEqual(cardinal(2, { fem: true }), 'две');
  assert.strictEqual(cardinal(1500000), 'один миллион пятьсот тысяч');
  assert.strictEqual(ordinal(2026), 'две тысячи двадцать шестого');
  assert.strictEqual(ordinal(3, 'nom'), 'третье');
  assert.strictEqual(ordinal(1990, 'prep'), 'тысяча девятьсот девяностом');
  assert.strictEqual(forSpeech('Сегодня 2 декабря 2026 года.'), 'Сегодня второе декабря две тысячи двадцать шестого года.');
  assert.strictEqual(forSpeech('До 3 декабря.'), 'До третьего декабря.');
  assert.strictEqual(forSpeech('Свободно 12,4 ГБ, загрузка 18%.'), 'Свободно двенадцать целых четыре десятых гигабайта, загрузка восемнадцать процентов.');
  assert.strictEqual(forSpeech('Через 2 минуты и 5 минут.'), 'Через две минуты и пять минут.');
  assert.strictEqual(forSpeech('Сейчас 23:45.'), 'Сейчас двадцать три сорок пять.');
  assert.strictEqual(forSpeech('Запустила llama.cpp, ветка fix/yt-cookies.'), 'Запустила лама си-пи-пи, ветка fix yt cookies.');
  assert.strictEqual(forSpeech('**Важно:** проверь `config.js` и https://x.y/z'), 'Важно: проверь и');
  assert.strictEqual(forSpeech('Сервер .107 и ПК.'), 'Сервер точка сто семь и пэ-ка.');
  assert.strictEqual(forSpeech('Список: 1) голос; 2) уши.'), 'Список: голос; уши.');
});

test('voice presets catalog: all 30 Samantha presets resolve by ID, family number, and RU/EN alias', () => {
  const { presets } = voice;
  assert.strictEqual(Object.keys(presets.PRESETS).length, 30);
  assert.strictEqual(presets.resolvePreset('warm').id, 'warm');
  assert.strictEqual(presets.resolvePreset('тепло').id, 'warm');
  assert.strictEqual(presets.resolvePreset('ухмылка').id, 'smirk');
  assert.strictEqual(presets.resolvePreset('03').id, 'smirk');
  assert.strictEqual(presets.resolvePreset('18').id, 'angry');
  assert.strictEqual(presets.resolvePreset('18+').id, 'desire');
  assert.strictEqual(presets.resolvePreset('колкое').id, 'annoyed_yenn');
  assert.strictEqual(presets.resolvePreset('смущение_робкое').id, 'embarrassment_shy');
  assert.strictEqual(presets.resolvePreset('nonexistent_xyz'), null);

  // If deployed on this machine, verify every single preset has both .wav and .txt on disk
  const fs = require('node:fs');
  if (fs.existsSync(presets.DEFAULTS.presetsDir)) {
    const listed = voice.listPresets();
    assert.strictEqual(listed.length, 30);
    assert.strictEqual(listed.filter((p) => p.available).length, 30);
  }
});

test('extractVoiceDirectives & createStreamTagFilter strip tags cleanly without touching normal brackets', () => {
  const { presets } = voice;
  const d1 = presets.extractVoiceDirectives('[react:вздох] [voice:ухмылка] Ну ты даёшь, конечно.');
  assert.strictEqual(d1.preset, 'smirk');
  assert.strictEqual(d1.reaction, 'sigh_breath');
  assert.strictEqual(d1.text, 'Ну ты даёшь, конечно.');

  const d2 = presets.extractVoiceDirectives('Проверь пункт [1] и [todo] в списке.');
  assert.strictEqual(d2.preset, null);
  assert.strictEqual(d2.reaction, null);
  assert.strictEqual(d2.text, 'Проверь пункт [1] и [todo] в списке.');

  // Streaming filter must never leak leading [voice:...] / [react:...] tokens
  const chunks = [];
  const filter = presets.createStreamTagFilter((c) => chunks.push(c));
  for (const part of ['[voi', 'ce:warm]', ' [react:sigh]', ' Привет, ', 'как дела?']) filter.push(part);
  filter.end();
  assert.strictEqual(chunks.join(''), 'Привет, как дела?');

  // Normal text passes straight through immediately on first chunk
  const plain = [];
  const f2 = presets.createStreamTagFilter((c) => plain.push(c));
  f2.push('Обычный ответ');
  assert.deepStrictEqual(plain, ['Обычный ответ']);
});

test('inferPreset: explicit override > Russian heuristics > branch bias > neutral', () => {
  const { presets } = voice;
  assert.strictEqual(presets.inferPreset('Обычная фраза', { preset: 'pride' }), 'pride');
  assert.strictEqual(presets.inferPreset('Обычная фраза', { emotion: 'ревность' }), 'jealousy');
  assert.strictEqual(presets.inferPreset('Тише, тише, я рядом, всё наладится.'), 'empathy');
  assert.strictEqual(presets.inferPreset('Прости, это моя ошибка.'), 'guilt');
  assert.strictEqual(presets.inferPreset('Хватит уже, меня это бесит!'), 'angry');
  assert.strictEqual(presets.inferPreset('Слушай, я не осуждаю. Почти.'), 'smirk');
  assert.strictEqual(presets.inferPreset('Просто скажи слово.', { branch: 'nsfw' }), 'desire');
  assert.strictEqual(presets.inferPreset('Сервер отвечает на порту 8767.'), 'neutral');
});

test('reactions library & concatWav join 24 kHz mono WAVs with clean silence gap', () => {
  const fs = require('node:fs');
  const { presets, concatWav, parseWavPcm } = voice;

  if (fs.existsSync(presets.DEFAULTS.reactionsDir)) {
    const inv = voice.listReactions();
    assert.ok(inv.total >= 150, `expected curated reactions library (>=150), got ${inv.total}`);
    const r1 = presets.pickReaction('вздох');
    const r2 = presets.pickReaction('sigh_breath');
    assert.ok(r1 && r2);
    assert.strictEqual(r1.kind, 'nonverbal');
    assert.notStrictEqual(r1.name, r2.name, 'multi-item slot avoids immediate repeat');

    const v1 = presets.pickReaction('flirt_tease');
    assert.ok(v1 && v1.kind === 'verbal');

    // Emotion-reaction compatibility guard
    assert.strictEqual(presets.matchReactionToPreset('laugh_full', 'joy'), 'laugh_full');
    assert.strictEqual(presets.matchReactionToPreset('laugh_full', 'smirk'), 'laugh_chuckle');
    assert.strictEqual(presets.matchReactionToPreset('laugh_full', 'neutral'), null);
    assert.strictEqual(presets.matchReactionToPreset('cry_sob', 'warm'), null);
    assert.strictEqual(presets.matchReactionToPreset('sigh_breath', 'sad'), 'sigh_breath');
  }

  const makeWav = (samples, rate = 24000) => {
    const pcm = Buffer.alloc(samples * 2);
    const hdr = Buffer.alloc(44);
    hdr.write('RIFF', 0, 'ascii');
    hdr.writeUInt32LE(36 + pcm.length, 4);
    hdr.write('WAVE', 8, 'ascii');
    hdr.write('fmt ', 12, 'ascii');
    hdr.writeUInt32LE(16, 16);
    hdr.writeUInt16LE(1, 20);
    hdr.writeUInt16LE(1, 22);
    hdr.writeUInt32LE(rate, 24);
    hdr.writeUInt32LE(rate * 2, 28);
    hdr.writeUInt16LE(2, 32);
    hdr.writeUInt16LE(16, 34);
    hdr.write('data', 36, 'ascii');
    hdr.writeUInt32LE(pcm.length, 40);
    return Buffer.concat([hdr, pcm]);
  };

  const joined = concatWav(makeWav(2400), makeWav(4800), { gapMs: 100 });
  const parsed = parseWavPcm(joined);
  assert.ok(parsed);
  assert.strictEqual(parsed.sampleRate, 24000);
  assert.strictEqual(parsed.data.length, (2400 + 2400 + 4800) * 2);

  // Mismatched sample rate falls back cleanly to speech WAV (wavB)
  const wavB = makeWav(1200, 24000);
  assert.strictEqual(concatWav(makeWav(1200, 16000), wavB), wavB);

  const hint = presets.promptHint({ includeIntimate: true });
  assert.ok(hint.includes('[voice:ID]') && hint.includes('[react:SLOT]'));
  assert.ok(hint.length < 1400, `promptHint stays compact (${hint.length} chars)`);
});

test('qwentts stream: a short first piece, then growing pieces cut at the quietest spot, nothing lost', async () => {
  const qw = require('../src/main/voice/qwentts');
  const SR = 24000;
  // 10 s of "speech" with a silent 20 ms gap at 1.05 s and at 5.0 s
  const pcm = Buffer.alloc(SR * 10 * 2);
  for (let i = 0; i < SR * 10; i++) {
    const t = i / SR;
    const quiet = (t >= 1.04 && t < 1.06) || (t >= 4.99 && t < 5.01);
    pcm.writeInt16LE(quiet ? 0 : Math.round(8000 * Math.sin(i / 7)), i * 2);
  }
  // the engine sends it in ~0.3 s blocks
  const blocks = []; for (let o = 0; o < pcm.length; o += SR * 0.3 * 2) blocks.push(pcm.subarray(o, o + SR * 0.3 * 2));
  let k = 0;
  const res = { body: { getReader: () => ({ read: async () => (k < blocks.length ? { value: blocks[k++], done: false } : { done: true }) }) } };
  const pieces = [];
  await qw.streamPieces(res, async (wav) => { pieces.push(wav); }, { firstSec: 1.2, grow: 3.3 });
  const secs = pieces.map((w) => (w.length - 44) / (SR * 2));
  assert.ok(Math.abs(secs[0] - 1.05) < 0.02, `first piece ends in the 1.05 s gap: ${secs[0]}`);
  assert.ok(Math.abs(secs[0] + secs[1] - 5.0) < 0.02, `second piece ends in the 5.0 s gap: ${secs[1]}`);
  assert.strictEqual(pieces.reduce((n, w) => n + w.length - 44, 0), pcm.length); // every sample played once
  assert.strictEqual(pieces[0].toString('ascii', 0, 4), 'RIFF');
});

test('accent: a stressed vowel becomes a capital, one-vowel words and the rest stay as they were', () => {
  const accent = require('../src/main/voice/accent');
  // a stressed word is lowercased first: one capital per word (21.12)
  assert.strictEqual(accent.capitalize('Зам+ок на двер+и сл+оман, а в з+амке живёт кор+оль.'), 'замОк на дверИ слОман, а в зАмке живёт корОль.');
  assert.strictEqual(accent.capitalize('Н+у т+ы же у н+ас, Д+аня, 7 ГБ'), 'Ну ты же у нас, дАня, 7 ГБ');
  assert.strictEqual(accent.capitalize('Сейч+ас ма+як, Маяк без отметки'), 'сейчАс маЯк, Маяк без отметки');
  assert.strictEqual(accent.capitalize('без ударений'), 'без ударений');
});

test('accent: without RUAccent the line goes out unchanged', async () => {
  const accent = require('../src/main/voice/accent');
  assert.strictEqual(await accent.stress('Это замок.', { accentPython: 'Z:/no/python.exe' }), 'Это замок.');
});

test('qwentts quietCut: a real pause between words wins over a quiet spot inside a word (call measure 21.12)', () => {
  const qw = require('../src/main/voice/qwentts');
  const SR = 24000;
  const pcm = Buffer.alloc(SR * 3 * 2);
  for (let i = 0; i < SR * 3; i++) {
    const t = i / SR;
    const inWord = t >= 1.10 && t < 1.13; // 30 ms stop consonant: digital silence, but inside a word
    const pause = t >= 1.40 && t < 1.50;  // 100 ms pause between words, a little past the target
    pcm.writeInt16LE(inWord ? 0 : pause ? Math.round(150 * Math.sin(i / 3)) : Math.round(8000 * Math.sin(i / 7)), i * 2);
  }
  const target = Math.round(SR * 1.2) * 2;
  const cut = qw.quietCut(pcm, target, 0.7, Math.round(SR * 0.5) * 2) / 2 / SR;
  assert.ok(cut > 1.40 && cut < 1.50, `cut in the pause, not the consonant: ${cut}`);
  // no pause anywhere: falls back to the quietest 20 ms before the target
  const flat = Buffer.alloc(SR * 2 * 2);
  for (let i = 0; i < SR * 2; i++) { const t = i / SR; flat.writeInt16LE(t >= 1.0 && t < 1.02 ? 0 : Math.round(8000 * Math.sin(i / 7)), i * 2); }
  const back = qw.quietCut(flat, Math.round(SR * 1.2) * 2, 0.4) / 2 / SR;
  assert.ok(Math.abs(back - 1.01) < 0.02, `fallback quietest spot: ${back}`);
});

test('sentence splitter: firstClauseChars starts the voice at the first comma after 20 chars (stream mode only)', () => {
  const { createSentenceSplitter, QWENTTS_SPLIT } = require('../src/main/voice/stream');
  const text = 'Я услышала тебя. Сейчас я скажу длинную реплику, чтобы проверить стыки. ';
  const stream = createSentenceSplitter({ ...QWENTTS_SPLIT, firstClauseChars: 20 });
  assert.deepStrictEqual(stream.push(text), ['Я услышала тебя. Сейчас я скажу длинную реплику,']);
  const pieces = createSentenceSplitter(QWENTTS_SPLIT);
  assert.deepStrictEqual(pieces.push(text), ['Я услышала тебя. Сейчас я скажу длинную реплику, чтобы проверить стыки.']);
});

test('accent: off by default since 21.12 — the line goes as written and RUAccent never starts', async () => {
  const accent = require('../src/main/voice/accent');
  assert.strictEqual(accent.available({}), false);
  assert.strictEqual(await accent.stress('Маяк и замок', {}), 'Маяк и замок');
  assert.strictEqual(await accent.stress('Маяк', { accentMode: 'dict' }), 'маЯк');
});
