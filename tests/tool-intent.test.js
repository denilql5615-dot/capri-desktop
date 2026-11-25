'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { toolIntent, wantsTerminal, useMainForTools, toolHints, TERMINAL_HINT } = require('../src/main/tool-intent');
const { Brains, FAST, MAIN } = require('../src/main/brains');
const { PhoneBridge } = require('../src/main/phone');

test('tool intent: terminal, documents, Docker, files and named tools need a tool', () => {
  const cases = [
    ['глянь через консоль что лежит в папке D:\\Capri', 'terminal'],
    ['удали папку D:\\tmp\\old через терминал', 'terminal'],
    ['в терминале посмотри версию node', 'terminal'],
    ['открой powershell и выведи процессы', 'terminal'],
    ['выполни команду git status', 'terminal'],
    ['run ls in the terminal', 'terminal'],
    ['Вызови terminal_run с командой Get-Date', 'terminal'],
    ['вызови инструмент для конвертации', 'explicit'],
    ['создай документ docx с планом на неделю', 'document'],
    ['сделай мне таблицу xlsx с расходами', 'document'],
    ['сохрани это в pdf', 'document'],
    ['какие контейнеры докера запущены', 'docker'],
    ['перезапусти контейнер freshrss', 'docker'],
    ['удали папку old из загрузок', 'files'],
    ['что лежит в папке Загрузки', 'files'],
  ];
  for (const [text, reason] of cases) {
    const got = toolIntent(text);
    assert.equal(got.needs, true, text);
    assert.equal(got.reason, reason, text);
  }
  assert.equal(toolIntent('глянь через консоль что лежит в папке D:\\Capri').terminal, true);
  assert.equal(wantsTerminal('через пш покажи диски'), true);
});

test('tool intent: plain chat stays plain', () => {
  for (const text of [
    'привет, как дела?',
    'что такое терминал в аэропорту',
    'расскажи анекдот',
    'как удалить папку в windows?',
    'напиши стих про осень',
    'консоль мне не нужна, давай просто поболтаем',
    'спасибо, всё понятно',
  ]) {
    assert.equal(toolIntent(text).needs, false, text);
    assert.equal(toolIntent(text).terminal, false, text);
  }
});

test('tool intent: a connector hit counts as a tool turn', () => {
  assert.deepEqual(toolIntent('что нового', { connectors: 1 }), { needs: true, terminal: false, reason: 'connector' });
  assert.equal(toolIntent('что нового', { connectors: 0 }).needs, false);
});

test('tool turns use the 26B; voice never cold-loads it', () => {
  assert.equal(useMainForTools({ needs: true }), true);
  assert.equal(useMainForTools({ needs: false }), false);
  assert.equal(useMainForTools({ needs: true, voice: true, mainLoaded: false }), false);
  assert.equal(useMainForTools({ needs: true, voice: true, mainLoaded: true }), true);
  assert.equal(useMainForTools({ needs: false, voice: true, mainLoaded: true }), false);
});

test('tool hints: terminal phrases point at terminal_run, not Kensaku', () => {
  assert.equal(toolHints(toolIntent('привет')), '');
  const hint = toolHints(toolIntent('глянь через консоль что в D:\\Capri'));
  assert.ok(hint.includes(TERMINAL_HINT));
  assert.match(hint, /terminal_run/);
  assert.match(hint, /не используй pc_tool_run и Kensaku/);
  assert.doesNotMatch(toolHints(toolIntent('создай документ docx')), /terminal_run/);
});

function fakeBrains() {
  const calls = [];
  const loaded = new Set([FAST]);
  const brains = new Brains({ ollama: {
    loadedModels: async () => [...loaded],
    unload: async (m) => { calls.push(['unload', m]); loaded.delete(m); return true; },
    warm: async (m, k) => { calls.push(['warm', m, k]); loaded.add(m); },
  } });
  return { brains, calls };
}

test('brains: a tool turn borrows the 26B and the next plain turn gives it back', async () => {
  const { brains, calls } = fakeBrains();
  assert.equal(await brains.use('main', { borrowed: true }), MAIN);
  assert.equal(brains.current(), MAIN);
  assert.equal(brains.borrowed, true);
  assert.equal(await brains.returnBorrowed(), true);
  assert.equal(brains.current(), FAST);
  assert.equal(brains.borrowed, false);
  assert.deepEqual(calls, [['unload', FAST], ['unload', MAIN], ['warm', FAST, -1]]);
  assert.equal(await brains.returnBorrowed(), false); // nothing borrowed: no swap
});

test('brains: the 26B asked for by name is not taken back by a plain turn', async () => {
  const { brains } = fakeBrains();
  await brains.use('main', { borrowed: true });
  await brains.use('main'); // "основная модель" after a tool turn: it is hers now
  assert.equal(brains.borrowed, false);
  assert.equal(await brains.returnBorrowed(), false);
  assert.equal(brains.current(), MAIN);
  const other = fakeBrains().brains;
  await other.use('main');
  await other.use('main', { borrowed: true }); // a tool turn never downgrades an explicit 26B
  assert.equal(other.borrowed, false);
});

test('phone bridge: a terminal request is a tool turn with the terminal hint; plain chat is not', async (t) => {
  const seen = [];
  const bridge = new PhoneBridge({
    token: () => 'k',
    persona: () => 'Персона.',
    speak: async () => null,
    chat: async (messages, _signal, opts) => {
      seen.push({ sys: messages[0].content, opts });
      return { text: 'ок', brain: 'stub' };
    },
  });
  const port = await bridge.start(0, '127.0.0.1');
  t.after(() => bridge.stop());
  const post = (body) => fetch(`http://127.0.0.1:${port}/chat`, {
    method: 'POST',
    headers: { 'x-capri-token': 'k' },
    body: JSON.stringify(body),
  }).then((r) => r.json());

  await post({ text: 'глянь через консоль что лежит в папке D:\\Capri' });
  assert.equal(seen.at(-1).opts.toolTurn, true);
  assert.equal(seen.at(-1).opts.voice, false);
  assert.ok(Array.isArray(seen.at(-1).opts.tools) && seen.at(-1).opts.tools.length > 0);
  assert.match(seen.at(-1).sys, /terminal_run/);

  await post({ text: 'расскажи анекдот про котов' });
  assert.equal(seen.at(-1).opts.toolTurn, false);
  assert.doesNotMatch(seen.at(-1).sys, /Просят консоль/);

  await post({ text: 'удали папку D:\\tmp\\x через терминал', voice: true });
  assert.equal(seen.at(-1).opts.toolTurn, true);
  assert.equal(seen.at(-1).opts.voice, true);

  // a temporary chat has no terminal: no terminal_run hint, the model is told so
  await post({ text: 'глянь через консоль что в D:\\Capri', ephemeral: true });
  assert.doesNotMatch(seen.at(-1).sys, /Просят консоль/);
  assert.match(seen.at(-1).sys, /терминала нет/);
});
