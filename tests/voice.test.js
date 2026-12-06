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
  const gone = voice.missing({ ttsServer: 'Z:/no/llama-server.exe', ttsDir: 'Z:/no', ttsRef: 'Z:/no/ref.wav' });
  assert.strictEqual(gone.length, 4);
  assert.strictEqual(voice.status().running, false);
});

test('usesIgpu detects Radeon 780M Vulkan1 vs CUDA0 override', () => {
  assert.strictEqual(voice.usesIgpu({ ttsDevice: 'Vulkan1' }), true);
  assert.strictEqual(voice.usesIgpu({ ttsDevice: 'CUDA0' }), false);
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
