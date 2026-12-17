'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Brains } = require('../src/main/brains');
const { route, run, textContext, redFlagsOf, URGENT_RULES } = require('../src/main/departments');
const medgemma = require('../src/main/departments/medgemma');
const engine = require('../src/main/ollama');

const said = 'Как понять результат анализа крови?';
const messages = [{ role: 'user', content: said }];
const cfg = { provider: 'ollama', departments: { medicine: 'medgemma' } };
function fixture() {
  const events = [];
  const ollama = {
    pick: async ({ model }) => { events.push(model); return { content: 'M' }; },
    loadedModels: async () => [],
    withSpecialist: async (fn) => { events.push('park'); return fn(); },
    warm: async (model) => events.push(model),
    chatTurn: async ({ model }) => ({ text: model }),
  };
  const brains = new Brains({ ollama });
  return { cfg, brains, ollama, events, messages, said };
}

test('Inkling selects the department independently of its configured model', async () => {
  for (const backend of ['medgemma', 'main', 'fast']) {
    const f = fixture();
    f.cfg = { ...cfg, departments: { medicine: backend } };
    const dept = await route(f);
    assert.equal(dept.id, 'medicine');
    assert.deepEqual(f.events, [f.brains.fast]);
    if (backend === 'medgemma') assert.equal(dept.model, medgemma.model);
    else assert.equal((await run(dept, messages, f)).text, f.brains[backend]);
  }
});

test('manual modes, cloud, disabled/unknown backends and images do not invoke the classifier', async () => {
  const f = fixture();
  for (const override of [{ thinkMode: 'flash' }, { thinkMode: 'brain' }, { router: false },
    { rp: true }, { provider: 'claude' }, { departments: { medicine: 'off' } }, { departments: { medicine: 'url' } }]) {
    assert.equal(await route({ ...f, cfg: { ...cfg, ...override } }), null);
  }
  assert.equal(await route({ ...f, messages: [{ ...messages[0], images: ['image'] }] }), null);
  assert.deepEqual(f.events, []);
});

test('ambiguous and ordinary classifications stay in normal chat, abort propagates', async () => {
  const f = fixture();
  for (const content of ['N', 'M or N', '']) {
    f.ollama.pick = async () => ({ content });
    assert.equal(await route(f), null);
  }
  f.ollama.pick = async () => { throw new Error('offline'); };
  assert.equal(await route(f), null);
  await assert.rejects(route({ ...f, signal: AbortSignal.abort() }), { name: 'AbortError' });
});

test('restore Inkling on success, failure and cancellation', async (t) => {
  t.mock.method(medgemma, 'available', () => true);
  for (const error of [null, new Error('RAM'), new DOMException('stop', 'AbortError')]) {
    const f = fixture();
    const dept = await route(f);
    const mock = t.mock.method(medgemma, 'generate', async () => {
      assert.equal(f.brains.current(), medgemma.model);
      if (error) throw error;
      return { text: 'ok' };
    });
    const result = run(dept, messages, f);
    if (error?.name === 'AbortError') await assert.rejects(result, error);
    else if (error) {
      const fallback = await result; // the department failed: Inkling answers, the reason is shown
      assert.equal(fallback.departmentError, 'RAM');
      assert.match(fallback.text, /^_\(Медотдел не ответил: RAM\. Отвечаю сама\.\)_\n\n/);
      assert.ok(fallback.text.endsWith(f.brains.fast));
    } else assert.equal((await result).text, 'ok');
    assert.deepEqual(f.events, [f.brains.fast, 'park', f.brains.fast]);
    assert.equal(f.brains.current(), f.brains.fast);
    assert.equal(f.brains.visionRunning, false);
    mock.mock.restore();
  }
});

test('no competing warmup or inference during a specialist turn', async () => {
  await engine.withSpecialist(async () => {
    assert.equal(await engine.warm('test'), undefined);
    await assert.rejects(engine.pick({}), /занята/);
    await assert.rejects(engine.withSpecialist(() => {}), /Дождись/);
  });
  await engine.withSpecialist(async () => {});
});

test('RAM guard requires five consecutive readings below 2 GiB', () => {
  let stopped = 0;
  const tick = medgemma.ramGuard(() => stopped++);
  for (const free of [1, 1, 1, 1, 2, 1, 1, 1, 1]) tick(free * 1024 ** 3);
  assert.equal(stopped, 0);
  tick(0);
  assert.equal(stopped, 1);
});

test('older turns can be dropped, never the latest question or system rules', () => {
  const system = { role: 'system', content: 'rules' };
  const long = { role: 'user', content: 'x'.repeat(13000) };
  assert.deepEqual(textContext([system, long, { role: 'assistant', content: 'old' }, ...messages]), [system, ...messages]);
  assert.throws(() => textContext([system, long]), /слишком длинный/);
});

test('only send text to our own server, return usage and await shutdown', async (t) => {
  const { EventEmitter } = require('node:events');
  let alias, closed, calls = 0;
  t.mock.method(require('node:fs'), 'existsSync', () => true);
  t.mock.method(require('node:child_process'), 'spawn', (_bin, args) => {
    alias = args[args.indexOf('--alias') + 1];
    closed = false;
    const proc = new EventEmitter();
    proc.exitCode = null;
    proc.kill = () => setImmediate(() => { closed = true; proc.emit('close', 0); });
    return proc;
  });
  let own = false;
  t.mock.method(global, 'fetch', async (url, opts) => {
    if (url.endsWith('/models')) return Response.json({ data: [{ id: own ? alias : 'other' }] });
    calls++;
    assert.deepEqual(JSON.parse(opts.body).messages, messages);
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content: 'ok' } }],
      usage: { prompt_tokens: 40, completion_tokens: 2 } });
  });
  await assert.rejects(medgemma.generate(messages), /Неожиданная модель/);
  assert.equal(closed, true);
  assert.equal(calls, 0);
  own = true;
  const result = await medgemma.generate(messages);
  assert.equal(result.text, 'ok');
  assert.equal(result.usage.evalTokens, 2);
  assert.equal(calls, 1);
  assert.equal(closed, true);
});

test('emergency signs are found in code, in everyday words', () => {
  const cases = {
    'у меня сильно давит в груди и отдаёт в руку': 'chest_pain',
    'боль в груди уже полчаса': 'chest_pain',
    'мама задыхается, что делать': 'breathing',
    'не могу дышать после укуса осы': 'breathing',
    'после орехов отекает горло': 'swelling',
    'у папы перекосило лицо и речь невнятная': 'stroke',
    'друг потерял сознание и не приходит в себя': 'unconscious',
    'у ребёнка судороги': 'seizure',
    'кровь не останавливается уже 20 минут': 'bleeding',
    'выпил целую пачку таблеток парацетамола': 'poisoning',
    'ребёнок проглотил батарейку': 'poisoning',
    'не хочу больше жить': 'self_harm',
  };
  for (const [text, id] of Object.entries(cases)) assert.ok(redFlagsOf(text).includes(id), text);
});

test('reference questions and ordinary complaints are not emergencies', () => {
  for (const text of ['что такое инфаркт и как он развивается', 'расскажи про инсульт у пожилых',
    'как понять результат анализа крови?', 'болит голова второй день', 'какие таблетки от изжоги бывают',
    'грудная клетка какие мышцы качать', 'отравление в игре сломано', '']) {
    assert.deepEqual(redFlagsOf(text), [], text);
  }
});

test('an emergency answers at once on Inkling with the urgent rules, no classifier, no MedGemma', async () => {
  const f = fixture();
  f.said = 'у меня сильная боль в груди и трудно дышать';
  const turn = [{ role: 'system', content: 'persona' }, { role: 'user', content: f.said }];
  f.messages = turn;
  let asked;
  f.ollama.chatTurn = async ({ model, messages: sent }) => { asked = sent; return { text: model }; };
  const dept = await route(f);
  assert.equal(dept.level, 3);
  assert.deepEqual(dept.redFlags, ['chest_pain', 'breathing']);
  assert.equal(dept.model, f.brains.fast);
  assert.deepEqual(f.events, []); // the classifier was not asked
  assert.equal((await run(dept, turn, f)).text, f.brains.fast);
  assert.equal(asked.filter((m) => m.role === 'system').length, 1);
  assert.ok(asked[0].content.startsWith('persona') && asked[0].content.includes(URGENT_RULES));
  assert.ok(!f.events.includes('park'));
});

test('a medical question without emergency signs goes to the department at level 2', async () => {
  const dept = await route(fixture());
  assert.equal(dept.level, 2);
  assert.deepEqual(dept.redFlags, []);
});
