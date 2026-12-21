'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  LOCAL_CONTEXT_DEFAULTS,
  CONTEXT_LIMITS,
  estimateTokens,
  resolveContextLimit,
  getContextLimits,
  buildContextStats,
} = require('../src/main/context-stats');
const { FAST, MAIN } = require('../src/main/brains');
const ollama = require('../src/main/ollama');
const { PhoneBridge } = require('../src/main/phone');
const { buildLocalCatalog } = require('../src/main/local-catalog');

test('CONTEXT_LIMITS exposes exact verified limits for local and cloud models', () => {
  assert.equal(LOCAL_CONTEXT_DEFAULTS.fast, 65536);
  assert.equal(LOCAL_CONTEXT_DEFAULTS.main, 16384);
  assert.equal(LOCAL_CONTEXT_DEFAULTS.qwen36, 32768);
  assert.equal(LOCAL_CONTEXT_DEFAULTS.aux, 16384);

  assert.equal(CONTEXT_LIMITS.e4b, 32768);
  assert.equal(CONTEXT_LIMITS['26b'], 32768);
  assert.equal(CONTEXT_LIMITS[FAST], 65536);
  assert.equal(CONTEXT_LIMITS[MAIN], 16384);
  assert.equal(CONTEXT_LIMITS.inkling, 65536);
  assert.equal(CONTEXT_LIMITS.qwen4, 16384);
  assert.equal(CONTEXT_LIMITS.qwen36, 32768);
  assert.equal(CONTEXT_LIMITS.qwen38, 16384);
  assert.equal(CONTEXT_LIMITS['capri-qwen36-heretic:latest'], 32768);
  assert.equal(CONTEXT_LIMITS['capri-qwen38-heretic:latest'], 16384);

  // Codex (~/.codex/models_cache.json)
  assert.equal(CONTEXT_LIMITS['gpt-6.2-sol'], 500000);
  assert.equal(CONTEXT_LIMITS['gpt-6.2-astra'], 272000);
  assert.equal(CONTEXT_LIMITS['gpt-6.1-terra'], 500000);

  // Claude 5.5 CLI (native 1M in claude.exe 2.1.321)
  assert.equal(CONTEXT_LIMITS.opus, 1000000);
  assert.equal(CONTEXT_LIMITS.sonnet, 1000000);
  assert.equal(CONTEXT_LIMITS.haiku, 1000000);
  assert.equal(CONTEXT_LIMITS['claude-opus-5-5'], 1000000);
  assert.equal(CONTEXT_LIMITS['claude-sonnet-5-5'], 1000000);
  assert.equal(CONTEXT_LIMITS['claude-haiku-5-5'], 1000000);

  // Antigravity & Gemini Web
  assert.equal(CONTEXT_LIMITS['gemini-4-carbon-low'], 1048576);
  assert.equal(CONTEXT_LIMITS['gemini-4-carbon-medium'], 1048576);
  assert.equal(CONTEXT_LIMITS['gemini-4-carbon-high'], 1048576);
  assert.equal(CONTEXT_LIMITS['gemini-4-neon-high'], 1048576);
  assert.equal(CONTEXT_LIMITS['gemini-4-argon-high'], 1048576);
  assert.equal(CONTEXT_LIMITS['gemini-4-hydrogen-xhigh'], 1048576);
  assert.equal(CONTEXT_LIMITS['gemini-3.8-flash-high'], 1048576);
  assert.equal(CONTEXT_LIMITS['gemini-pro-orchestrator-neon'], 1048576);
  assert.equal(CONTEXT_LIMITS['gemini-pro-orchestrator-g1-pro'], 1048576);
  assert.equal(CONTEXT_LIMITS['claude-opus-5-5-medium'], 1000000);
  assert.equal(CONTEXT_LIMITS['claude-sonnet-5-5-medium'], 1000000);
  assert.equal(CONTEXT_LIMITS['orchestrator-claude-opus'], 1000000);
  assert.equal(CONTEXT_LIMITS['gemini-web-neon'], 1048576);
  assert.equal(CONTEXT_LIMITS['gemini-web-hydrogen'], 1048576);
});

test('resolveContextLimit and getContextLimits honor live ollama.ctxFor overrides', (t) => {
  const prevFast = ollama.ctxFor(FAST);
  const prevMain = ollama.ctxFor(MAIN);
  ollama.setContextFor(FAST, 24576);
  ollama.setContextFor(MAIN, 20480);
  t.after(() => {
    ollama.setContextFor(FAST, prevFast);
    ollama.setContextFor(MAIN, prevMain);
  });

  assert.equal(resolveContextLimit('e4b', 'ollama'), 24576);
  assert.equal(resolveContextLimit(FAST, 'ollama'), 24576);
  assert.equal(resolveContextLimit('26b', 'ollama'), 20480);
  assert.equal(resolveContextLimit(MAIN, 'ollama'), 20480);
  assert.equal(resolveContextLimit('hf.co/llmfan46/Qwen3.6-35B-A3B-uncensored-heretic-GGUF', 'ollama'), 32768);

  const liveMap = getContextLimits();
  assert.equal(liveMap.e4b, 24576);
  assert.equal(liveMap.auto, 24576);
  assert.equal(liveMap[FAST], 24576);
  assert.equal(liveMap['26b'], 20480);
  assert.equal(liveMap[MAIN], 20480);
  assert.equal(liveMap.qwen36, 32768);
  assert.equal(liveMap.qwen38, 16384);
});

test('phone /ping and /agents publish profile-aware windows without changing measured turns', async (t) => {
  const primary = 'capri-qwen4-iq2:poly';
  const low = primary + '-64k';
  const retired = primary + '-32k';
  const poly = {
    inklingOnPoly: (model) => model === FAST || model === 'capri-inkling-gsq-uncensored:turbo',
    inklingContext: () => 262144,
    isTargetModel: (model) => [primary, low, retired].includes(model),
    available: (spec) => spec === 'qwen',
    installedNames: () => [primary, low],
    profileFor: (model) => ({ ctx: model === primary ? 131072 : 65536 }),
  };
  const ctxFor = (model) => model === FAST ? 65536 : model === MAIN ? 16384 : null;
  const use = { poly, ctxFor };
  const limits = () => getContextLimits(use);
  const bridge = new PhoneBridge({
    token: () => 'context-test',
    contextLimits: limits,
    agentsList: async () => ({ contextLimits: limits() }),
  });
  const port = await bridge.start(0, '127.0.0.1');
  t.after(() => bridge.stop());
  for (const endpoint of ['ping', 'agents']) {
    const reply = await fetch('http://127.0.0.1:' + port + '/' + endpoint, { headers: { 'x-capri-token': 'context-test' } });
    assert.equal(reply.status, 200);
    const { contextLimits: m } = await reply.json();
    assert.equal(m.auto, 262144);
    assert.equal(m.inkling, 262144);
    assert.equal(m[FAST], 262144);
    assert.equal(m.qwen4_poly, 131072);
    assert.equal(m[primary], 131072);
    assert.equal(m.analyst, 131072);
    assert.equal(m.qwen4_poly64, 65536);
    assert.equal(m[low], 65536);
    assert.equal(m.qwen4_poly32, undefined);
    assert.equal(m.qwen4, 16384);
    assert.equal(m[MAIN], 16384);
  }
  const catalog = buildLocalCatalog([FAST, MAIN, primary, low], { fast: FAST, large: primary, poly });
  assert.match(catalog.auto.subtitle, /Inkling 256K PolyStrata.*Qwen 4 128K/);
  assert.equal(catalog.models.find((m) => m.id === 'inkling').defaultCtx, 262144);
  assert.equal(catalog.models.find((m) => m.id === 'qwen4').defaultCtx, 16384);
  assert.equal(resolveContextLimit('auto', 'ollama', use), 262144);
  assert.equal(resolveContextLimit('qwen4_poly', 'ollama', use), 131072);
  assert.equal(resolveContextLimit(low, 'ollama', use), 65536);
  assert.equal(resolveContextLimit('qwen4', 'ollama', use), 16384);
  assert.equal(buildContextStats({ model: primary, provider: 'ollama', maxTokens: 65536, actualPromptTokens: 23 }).maxTokens, 65536);
});

test('Inkling HUD respects Turbo profile when PolyStrata is unavailable', () => {
  const poly = {
    inklingOnPoly: () => false,
    isTargetModel: () => false,
    installedNames: () => [],
  };
  const inklingTurbo = {
    isTargetModel: (model) => model === FAST,
    available: () => true,
    resolveProfile: () => ({ ctx: 32768 }),
  };
  const use = { poly, inklingTurbo, ctxFor: () => 65536 };
  assert.match(buildLocalCatalog([FAST, MAIN], use).auto.subtitle, /Inkling 32K Turbo/);
  assert.equal(getContextLimits(use).auto, 32768);
  assert.equal(resolveContextLimit('inkling', 'ollama', use), 32768);
  assert.equal(getContextLimits(use).qwen4_poly, undefined);
  inklingTurbo.available = () => false;
  assert.equal(getContextLimits(use).auto, 65536);
});

test('estimateTokens differentiates Cyrillic (~3.2 chars/tok), Latin (~4 chars/tok), and code density', () => {
  assert.equal(estimateTokens(''), 0);
  assert.equal(estimateTokens(null), 0);

  const cyrillic = 'а'.repeat(320);
  assert.equal(estimateTokens(cyrillic), 100);

  const latin = 'a'.repeat(400);
  assert.equal(estimateTokens(latin), 100);

  const code = 'const fn = (a, b) => ({ sum: a + b, ok: [1, 2, 3] });'.repeat(4);
  const plainLatin = 'a'.repeat(code.length);
  assert.ok(estimateTokens(code) > estimateTokens(plainLatin));
});

test('buildContextStats returns estimated breakdown when no actual usage is supplied', () => {
  const stats = buildContextStats({
    model: 'gpt-6.2-astra',
    provider: 'codex',
    systemPrompt: 'Ты ассистент ALTAI:RE.',
    skillsText: 'Режим caveman: кратко.',
    memoryText: 'Заметка из Obsidian по проекту HZ-1.',
    toolsText: 'Your working folder is D:\\Capri.',
    messages: [
      { role: 'user', content: 'Разбери план Блока 1.5' },
      { role: 'assistant', content: 'Готово: расчёт контекста готов.' },
    ],
  });

  assert.equal(stats.model, 'gpt-6.2-astra');
  assert.equal(stats.provider, 'codex');
  assert.equal(stats.maxTokens, 272000);
  assert.equal(stats.source, 'estimated');
  const sum = stats.breakdown.messages + stats.breakdown.systemPrompt + stats.breakdown.skills + stats.breakdown.memory + stats.breakdown.tools;
  assert.equal(stats.usedTokens, sum);
  assert.equal(stats.freeTokens, 272000 - stats.usedTokens);
  assert.equal(stats.breakdown.free, stats.freeTokens);
  assert.ok(stats.breakdown.messages > 0);
  assert.ok(stats.breakdown.systemPrompt > 0);
  assert.ok(stats.breakdown.skills > 0);
  assert.ok(stats.breakdown.memory > 0);
  assert.ok(stats.breakdown.tools > 0);
});

test('buildContextStats scales proportionally to actual prompt + eval tokens with exact integer sum', () => {
  const stats = buildContextStats({
    model: 'e4b',
    provider: 'ollama',
    maxTokens: 32768,
    systemPrompt: 'Системная инструкция '.repeat(20),
    skillsText: 'Скилл caveman '.repeat(10),
    memoryText: 'Контекст Obsidian '.repeat(15),
    toolsText: 'Инструмент PIM '.repeat(5),
    messages: [
      { role: 'user', content: 'Сообщение пользователя '.repeat(30) },
      { role: 'assistant', content: 'Ответ модели '.repeat(20) },
    ],
    actualPromptTokens: 4200,
    actualEvalTokens: 800,
  });

  assert.equal(stats.source, 'actual');
  assert.equal(stats.usedTokens, 5000);
  assert.equal(stats.freeTokens, 32768 - 5000);
  assert.equal(stats.breakdown.free, 27768);
  assert.equal(stats.percent, 15.3);
  const sum = stats.breakdown.messages + stats.breakdown.systemPrompt + stats.breakdown.skills + stats.breakdown.memory + stats.breakdown.tools;
  assert.equal(sum, 5000);
  assert.ok(stats.breakdown.messages > stats.breakdown.systemPrompt);
  assert.ok(stats.breakdown.systemPrompt > stats.breakdown.tools);
});

test('buildContextStats clamps freeTokens at 0 and percent at 100 when usage exceeds maxTokens', () => {
  const stats = buildContextStats({
    model: 'qwen36',
    provider: 'ollama',
    maxTokens: 16384,
    actualPromptTokens: 18000,
    actualEvalTokens: 1000,
  });
  assert.equal(stats.source, 'actual');
  assert.equal(stats.usedTokens, 19000);
  assert.equal(stats.freeTokens, 0);
  assert.equal(stats.breakdown.free, 0);
  assert.equal(stats.breakdown.messages, 19000);
  assert.equal(stats.percent, 100);
});

test('agent CLI usage splits into start of the answer and work, not into Capri texts', () => {
  const st = buildContextStats({ model: 'claude-opus-5-5', provider: 'claude', skillsText: 'x'.repeat(40000), messages: [{ role: 'user', content: 'hi' }],
    actualPromptTokens: 150000, actualEvalTokens: 2000, actualBaseTokens: 92000 });
  assert.strictEqual(st.split, 'cloud');
  assert.strictEqual(st.source, 'actual');
  assert.strictEqual(st.breakdown.systemPrompt, 92000);
  assert.strictEqual(st.breakdown.messages, 60000);
  assert.strictEqual(st.breakdown.skills, 0);
  const codex = buildContextStats({ model: 'gpt-6.2-sol', provider: 'codex', actualPromptTokens: 20000, actualEvalTokens: 20, actualEstimated: true });
  assert.strictEqual(codex.source, 'estimated');
  assert.strictEqual(codex.breakdown.messages, 20020);
  const api = buildContextStats({ model: 'claude-opus-5-5', provider: 'anthropic', skillsText: 'x'.repeat(400), actualPromptTokens: 1000, actualEvalTokens: 0 });
  assert.strictEqual(api.split, undefined);
  assert.ok(api.breakdown.skills > 0);
});
