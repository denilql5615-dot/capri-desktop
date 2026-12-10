'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { modeBrain, thinkMode } = require('../src/main/brains');

test('think modes: ⚡ flash keeps every turn on Inkling unless you name the big one', () => {
  assert.equal(modeBrain('flash', { said: 'разбери этот длинный отчёт и найди ошибки в расчётах' }), 'fast');
  assert.equal(modeBrain('flash', { said: 'основная модель, разбери', explicitMain: true }), 'main');
});

test('think modes: 🧠 brain sends tasks to Qwen, chat and the lightest asks stay with Inkling', () => {
  assert.equal(modeBrain('brain', { said: 'посчитай, сколько плитки нужно на кухню 3 на 4 с запасом 10 процентов' }), 'main');
  assert.equal(modeBrain('brain', { said: 'привет, как ты?', smallTalk: true }), 'fast');
  assert.equal(modeBrain('brain', { said: 'сколько времени' }), 'fast');
  assert.equal(modeBrain('brain', { said: 'быстро ответь: столица Франции и население в двух словах', explicitFast: true }), 'fast');
});

test('think modes: no mode leaves the usual auto rules; unknown values are ignored', () => {
  assert.equal(modeBrain('', { said: 'что угодно длинное и сложное для проверки правил' }), null);
  assert.equal(thinkMode({ thinkMode: 'turbo' }), '');
  assert.equal(thinkMode({ thinkMode: 'brain' }), 'brain');
});
