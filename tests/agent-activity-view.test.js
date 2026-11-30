'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

class Element {
  children = [];
  parentNode = null;
  textContent = '';
  append(...children) {
    for (const child of children) {
      child.parentNode = this;
      this.children.push(child);
    }
  }
  replaceChildren(...children) {
    for (const child of this.children) child.parentNode = null;
    this.children = [];
    this.append(...children);
  }
  remove() {
    if (this.parentNode) this.parentNode.children = this.parentNode.children.filter((child) => child !== this);
    this.parentNode = null;
  }
  setAttribute() {}
}

test('step label shows real counters only while the tool is running', async () => {
  const { stepLabel } = await import('../src/renderer/js/agent-activity.js');
  const step = { kind: 'tool', state: 'running', label: 'ComfyUI', detail: {
    progress: { phase: 'generation', text: 'Генерирую изображение', current: 3, total: 30 },
  } };
  assert.equal(stepLabel(step), 'Шаг 3 из 30 · Генерирую изображение');
  assert.equal(stepLabel({ ...step, state: 'done' }), 'ComfyUI');
});

test('temporary progress does not write renderer history', async (t) => {
  const { connectAgentActivity } = await import('../src/renderer/js/agent-activity.js');
  global.document = { createElement: () => new Element() };
  let writes = 0;
  const storage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: () => null, setItem: () => { writes += 1; },
  } });
  t.after(() => {
    delete global.document;
    if (storage) Object.defineProperty(globalThis, 'localStorage', storage);
    else delete globalThis.localStorage;
  });
  let emit;
  connectAgentActivity({ onAgentActivity: (listener) => { emit = listener; } }, new Element(), () => 'private');
  const send = (event) => emit({ id: 'private', runId: 'run', agent: 'altair', event });
  send({ kind: 'turn', state: 'running' });
  send({ id: 'drawing', kind: 'tool', state: 'running', detail: { progress: { phase: 'masking', text: 'Private detail' } } });
  send({ kind: 'turn', state: 'done', transient: true });
  assert.equal(writes, 0);
});

test('the feed updates one row per step, ignores an earlier turn, shows the last three, opens the whole chain', async (t) => {
  const { connectAgentActivity } = await import('../src/renderer/js/agent-activity.js');
  global.document = { createElement: () => new Element() };
  t.after(() => { delete global.document; });
  const list = new Element();
  let emit;
  connectAgentActivity({ onAgentActivity: (listener) => { emit = listener; } }, list, () => 'chat');
  const send = (runId, event) => emit({ id: 'chat', runId, agent: 'codex', event });
  send('old', { kind: 'turn', state: 'running' });
  send('current', { kind: 'turn', state: 'running' });
  send('old', { id: 'late', kind: 'tool', state: 'done' });
  send('current', { id: 'm', kind: 'message', text: 'Смотрю тесты.', state: 'done' });
  send('current', { id: 'command', kind: 'command', name: 'git', state: 'running', detail: { command: 'git status' } });
  send('current', { id: 'command', kind: 'command', name: 'git', state: 'failed' });
  send('current', { id: 'skill', kind: 'skill', name: 'wiki-query', state: 'done' });
  send('current', { id: 'think', kind: 'thinking', state: 'running' });
  send('current', { kind: 'turn', state: 'stopped' });
  assert.equal(list.children.length, 1);
  const [head, steps] = list.children[0].children;
  assert.equal(head.children[0].textContent, 'Остановлено');
  const rows = () => steps.children.map((row) => [row.className, row.children[1].textContent, row.children[2].textContent]);
  assert.deepEqual(rows(), [
    ['agent-activity__step is-failed', 'Выполнено git status', 'Ошибка'],
    ['agent-activity__step is-done', 'Скиллы подключены · 1', 'Готово'],
    ['agent-activity__step is-running', 'Обрабатываю запрос', 'Остановлено'],
  ]);
  head.onclick();
  assert.equal(steps.children.length, 4);
  assert.equal(rows()[0][1], 'Смотрю тесты.');
});

test('multiple plugins and skills collapse into single summary rows that reveal their full lists on click', async (t) => {
  const { connectAgentActivity } = await import('../src/renderer/js/agent-activity.js');
  global.document = { createElement: () => new Element() };
  t.after(() => { delete global.document; });
  const list = new Element();
  let emit;
  connectAgentActivity({ onAgentActivity: (listener) => { emit = listener; } }, list, () => 'chat');
  const send = (event) => emit({ id: 'chat', runId: 'r1', agent: 'altair', event });
  send({ kind: 'turn', state: 'running' });
  send({ id: 'p1', kind: 'plugin', name: 'docs-office-pack', state: 'done' });
  send({ id: 'p2', kind: 'plugin', name: 'hookify', state: 'done' });
  send({ id: 'p3', kind: 'plugin', name: 'security-guard', state: 'done' });
  send({ id: 's1', kind: 'skill', name: 'second-brain', state: 'done' });
  send({ id: 's2', kind: 'skill', name: 'ponytail', state: 'done' });
  send({ id: 't1', kind: 'tool', name: 'freshrss', logoId: 'freshrss', label: 'FreshRSS · заголовки', state: 'done' });
  send({ kind: 'turn', state: 'done' });

  const [, steps] = list.children[0].children;
  assert.deepEqual(steps.children.map((row) => row.children[1].textContent), [
    'Плагины подключены · 3',
    'Скиллы подключены · 2',
    'FreshRSS · заголовки',
  ]);
  steps.children[0].onclick();
  const pluginDetail = steps.children[0].children[3];
  assert.ok(pluginDetail.textContent.includes('docs-office-pack'));
  assert.ok(pluginDetail.textContent.includes('hookify'));
  assert.ok(pluginDetail.textContent.includes('security-guard'));
  steps.children[1].onclick();
  const skillDetail = steps.children[1].children[3];
  assert.ok(skillDetail.textContent.includes('second-brain'));
  assert.ok(skillDetail.textContent.includes('ponytail'));
});

test('step.icon, step.label, awaiting state, and expanded detail with target/exitCode render safely', async (t) => {
  const { connectAgentActivity } = await import('../src/renderer/js/agent-activity.js');
  global.document = { createElement: () => new Element() };
  t.after(() => { delete global.document; });
  const list = new Element();
  let emit;
  connectAgentActivity({ onAgentActivity: (listener) => { emit = listener; } }, list, () => 'chat');
  emit({ id: 'chat', runId: 'r1', agent: 'local', event: { kind: 'turn', state: 'running' } });
  emit({
    id: 'chat',
    runId: 'r1',
    agent: 'local',
    event: {
      id: 't1',
      kind: 'command',
      name: 'terminal_run',
      icon: 'terminal',
      label: 'Терминал',
      state: 'awaiting',
      detail: { command: 'rm -rf temp', target: 'D:\\Capri\\temp', exitCode: 1, output: 'denied' },
    },
  });
  const [head, steps] = list.children[0].children;
  assert.equal(head.children[0].textContent, 'Терминал · Ждёт подтверждения');
  const row = steps.children[0];
  assert.ok(row.children[0].innerHTML.includes('<svg'));
  assert.equal(row.children[1].textContent, 'Терминал');
  assert.equal(row.children[2].textContent, 'Ждёт подтверждения');
  row.onclick();
  const detailBox = row.children[3];
  assert.ok(detailBox.textContent.includes('$ rm -rf temp'));
  assert.ok(detailBox.textContent.includes('→ D:\\Capri\\temp'));
  assert.ok(detailBox.textContent.includes('exit 1'));
  assert.ok(detailBox.textContent.includes('denied'));
});

test('background step continues updating after turn finishes and never leaks transient turns to localStorage', async (t) => {
  const { connectAgentActivity } = await import('../src/renderer/js/agent-activity.js');
  const storage = new Map();
  global.document = { createElement: () => new Element() };
  global.localStorage = {
    getItem: (k) => storage.get(k) ?? null,
    setItem: (k, v) => storage.set(k, String(v)),
  };
  t.after(() => { delete global.document; delete global.localStorage; });
  const list = new Element();
  let emit;
  connectAgentActivity({ onAgentActivity: (listener) => { emit = listener; } }, list, () => 'chat-bg');

  emit({ id: 'chat-bg', runId: 'r1', agent: 'altair', event: { kind: 'turn', state: 'running' } });
  emit({ id: 'chat-bg', runId: 'r1', agent: 'altair', event: { id: 'lora', kind: 'tool', name: 'comfyui', logoId: 'onetrainer', background: true, state: 'running', detail: { progress: { phase: 'captioning', text: 'OneTrainer · подписываю кадры 1 из 5' } } } });
  emit({ id: 'chat-bg', runId: 'r1', agent: 'altair', event: { kind: 'turn', state: 'done' } });

  const [head, steps] = list.children[0].children;
  assert.equal(head.children[0].textContent, 'OneTrainer · подписываю кадры 1 из 5');
  assert.equal(steps.children[0].children[2].textContent, 'В работе');

  emit({ id: 'chat-bg', runId: 'r1', agent: 'altair', event: { id: 'lora', kind: 'tool', background: true, state: 'running', detail: { progress: { phase: 'training', text: 'OneTrainer · эпоха 3 из 10' } } } });
  assert.equal(head.children[0].textContent, 'OneTrainer · эпоха 3 из 10');

  emit({ id: 'chat-bg', runId: 'r1', agent: 'altair', event: { id: 'lora', kind: 'tool', background: true, state: 'done', label: 'OneTrainer · готова' } });
  assert.equal(head.children[0].textContent, 'Готово');
  assert.equal(steps.children[0].children[1].textContent, 'OneTrainer · готова');
  assert.equal(steps.children[0].children[2].textContent, 'Готово');
  assert.ok(storage.get('altai.activity.v1')?.includes('OneTrainer · готова'));

  emit({ id: 'priv', runId: 'r2', agent: 'altair', event: { kind: 'turn', state: 'running', transient: true } });
  emit({ id: 'priv', runId: 'r2', agent: 'altair', event: { id: 'bg', kind: 'tool', background: true, state: 'done', label: 'Приватное действие' } });
  emit({ id: 'priv', runId: 'r2', agent: 'altair', event: { kind: 'turn', state: 'done', transient: true } });
  assert.equal(storage.get('altai.activity.v1')?.includes('Приватное действие'), false);
});
