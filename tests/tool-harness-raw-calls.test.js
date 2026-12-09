'use strict';

// Calls the local models leave as text (2026-12-09 control run): Qwen's broken XML in the GitHub Actions block,
// Inkling's own markers in the web block. Run only a known tool with valid arguments, never a quoted one,
// never the same one twice; one chance to fix; a raw call that stays is cut out and marked.
const test = require('node:test');
const assert = require('node:assert');
const { ToolHarness, buildToolRegistry, parseTextToolCall, hasRawToolCall, stripRawToolCall } = require('../src/main/tool-harness');
const { registry } = require('../scripts/control-checks/marketing-check');

const tools = new Map([['web_search', {}], ['web_read', {}]]);
const QWEN_BROKEN = '<tool_call>\n<function=\n</parameter>\n</function>\n</tool_call><tool_call>\n<function=\n</parameter>\n</function>\n</tool_call>';
const INKLING_WEB = '<|message_model|>web_read<|content_invoke_tool_json|>{"name":"web_read","args":{"url":"https://www.rockcor.ru/news/news_music/813-gruppa-ametist.html"}}';

test('marketing captures opened sources while ordinary tool results omit the registry', async () => {
  const url = 'https://example.com/public-report';
  const deps = { webSearch: async () => ({
    results: [{ url, title: 'Public report', snippet: 'Primary source' }],
    pages: [{ url, title: 'Public report', text: 'Public source. Published 2026-12-09. '.repeat(12) }],
  }) };
  const normal = buildToolRegistry(deps).find((tool) => tool.name === 'web_search');
  const marketing = buildToolRegistry(deps, { benchPolicy: { captureWebRegistry: true } })
    .find((tool) => tool.name === 'web_search');
  assert.equal((await normal.execute({ query: 'public market' })).benchSources, undefined);
  const result = await marketing.execute({ query: 'public market' });
  assert.deepEqual(registry([result.benchSources]).map(({ url, opened }) => ({ url, opened })), [{ url, opened: true }]);
});

test('Qwen XML: a valid call parses; an empty function name does not, but counts as raw syntax', () => {
  const ok = parseTextToolCall('Ищу.\n<tool_call>\n<function=web_search>\n<parameter=query>\nThis is Хорошо 306\n</parameter>\n</function>\n</tool_call>', tools);
  assert.equal(ok.call.function.name, 'web_search');
  assert.deepEqual(ok.call.function.arguments, { query: 'This is Хорошо 306' });
  assert.equal(ok.before, 'Ищу.');
  assert.equal(parseTextToolCall(QWEN_BROKEN, tools), null);
  assert.equal(hasRawToolCall(QWEN_BROKEN), true);
});

test('Inkling markers: the call parses and its wrapper is not left as text', () => {
  const r = parseTextToolCall(INKLING_WEB, tools);
  assert.equal(r.call.function.name, 'web_read');
  assert.match(r.call.function.arguments.url, /rockcor\.ru/);
  assert.equal(r.before, '');
});

test('unknown or disabled tool, and a call quoted in code, are not run; quoted is not raw either', () => {
  assert.equal(parseTextToolCall('{"name":"terminal_run","arguments":{"cmd":"x"}}', tools), null);
  const quoted = 'Так выглядит вызов:\n```\n{"name":"web_search","arguments":{"query":"x"}}\n```\nГотово.';
  assert.equal(parseTextToolCall(quoted, tools), null);
  assert.equal(hasRawToolCall(quoted), false);
  assert.equal(stripRawToolCall(`Итог по задаче.\n${QWEN_BROKEN}`), 'Итог по задаче.');
});

function harness(calls) {
  return new ToolHarness({ webSearch: async (q) => { calls.push(q); return { results: [{ title: 'r', url: 'https://e.example/', snippet: 's' }], pages: [] }; } });
}

test('a broken call gets one fix-up; the model then answers in words: no mark', async () => {
  const calls = []; let step = 0; const seen = [];
  const res = await harness(calls).runLoop({
    messages: [{ role: 'user', content: 'проверь workflow' }],
    async runTurn({ messages }) {
      step += 1; seen.push(messages.at(-1).content);
      return step === 1 ? { text: QWEN_BROKEN, toolCalls: [] } : { text: 'Нашла три проблемы: K1, K2, K7.', toolCalls: [] };
    },
  });
  assert.match(seen[1], /неполный или неверный вызов/);
  assert.equal(res.text, 'Нашла три проблемы: K1, K2, K7.');
  assert.deepEqual(res.diagnostics, { rawToolCallFinal: false, rawCallRepairTried: true });
  assert.deepEqual(calls, []);
});

test('a raw call that stays after the fix-up is cut out and marked, not taken as the answer', async () => {
  const res = await harness([]).runLoop({
    messages: [{ role: 'user', content: 'проверь workflow' }],
    async runTurn() { return { text: `Частичный разбор.\n${QWEN_BROKEN}`, toolCalls: [] }; },
  });
  assert.equal(res.text, 'Частичный разбор.');
  assert.equal(res.diagnostics.rawToolCallFinal, true);
});

test('a text call runs once; the same call again is not run a second time', async () => {
  const calls = []; let step = 0;
  const typed = '{"name":"web_search","arguments":{"query":"Аметист"}}';
  const res = await harness(calls).runLoop({
    messages: [{ role: 'user', content: 'найди группу Аметист' }],
    async runTurn() {
      step += 1;
      if (step <= 2) return { text: typed, toolCalls: [] };
      return { text: 'Рижская группа «Аметист».', toolCalls: [] };
    },
  });
  assert.deepEqual(calls, ['Аметист']);
  assert.equal(res.text, 'Рижская группа «Аметист».');
  assert.equal(res.diagnostics.rawToolCallFinal, false);
});

test('no calls left (limit): a valid typed call is not run, she is asked to finish in words', async () => {
  const calls = []; let step = 0; const seen = [];
  const res = await harness(calls).runLoop({
    messages: [{ role: 'user', content: 'найди' }],
    maxSteps: 0,
    async runTurn({ messages }) {
      step += 1; seen.push(messages.at(-1).content);
      return step === 1 ? { text: INKLING_WEB, toolCalls: [] } : { text: 'По найденному: ссылка выше.', toolCalls: [] };
    },
  });
  assert.deepEqual(calls, []);
  assert.match(seen[1], /больше недоступны/);
  assert.equal(res.text, 'По найденному: ссылка выше.');
});
