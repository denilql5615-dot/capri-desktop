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

test('speech.usesOwnVoice: her own voice unless VoiceStudio is picked', () => {
  const speech = require('../src/main/speech');
  assert.strictEqual(speech.usesOwnVoice({}), true);
  assert.strictEqual(speech.usesOwnVoice({ ttsEngine: 'altair' }), true);
  assert.strictEqual(speech.usesOwnVoice({ ttsEngine: 'voicestudio' }), false);
});
