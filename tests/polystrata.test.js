'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
// these tests describe the IQ2 profiles: load them so even on a PC where the Heretic files are ready (the
// Heretic case runs in its own process below, without this variable)
process.env.CAPRI_POLY_QWEN_IQ2 = '1';
const poly = require('../src/main/polystrata');
const catalog = require('../src/main/local-catalog');
delete process.env.CAPRI_POLY_QWEN_IQ2;

test('fast Qwen 4 names map to the PolyStrata profiles, other models do not', () => {
  assert.equal(poly.isTargetModel('capri-qwen4-iq2:poly'), true);
  assert.equal(poly.profileFor('capri-qwen4-iq2:poly').ctx, 16384);
  assert.equal(poly.profileFor('capri-qwen4-iq2:poly-32k').ctx, 32768);
  assert.equal(poly.profileFor('capri-qwen4-iq2:poly-64k').ctx, 65536);
  assert.ok(poly.PROFILES['16k'].args.includes('q8_0'));
  assert.ok(poly.PROFILES['64k'].args.includes('--basinkv'), 'long windows use BasinKV');
  assert.ok(!poly.PROFILES['64k'].args.includes('q8_0'), 'BasinKV refuses --kv q8_0');
  for (const other of ['capri-qwen4-35b-a3b:noproj', 'capri-inkling-gsq-uncensored:noproj', 'capri-qwen4-iq2:poly-128k', '']) {
    assert.equal(poly.isTargetModel(other), false, other);
  }
});

test('complete Heretic files select 128K and incomplete files preserve the old profile', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-heretic-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const modelDir = path.join(root, 'models', 'GSQ-RCO-Heretic-v2');
  fs.mkdirSync(modelDir, { recursive: true });
  const code = `
    const poly = require('./src/main/polystrata');
    const catalog = require('./src/main/local-catalog');
    console.log(JSON.stringify([
      poly.profileFor(), poly.profileFor('capri-qwen4-iq2:poly-32k').ctx,
      catalog.findEntryByModelName('capri-qwen4-iq2:poly').defaultCtx,
    ]));
  `;
  const read = () => JSON.parse(execFileSync(process.execPath, ['-e', code], {
    cwd: path.join(__dirname, '..'),
    encoding: 'utf8',
    env: { ...process.env, CAPRI_POLYSTRATA_DIR: root, CAPRI_POLY_QWEN_IQ2: '0' },
  }));
  fs.writeFileSync(path.join(modelDir, 'READY'), '');
  assert.equal(read()[0].ctx, 16384);
  for (const index of [1, 2]) {
    fs.writeFileSync(path.join(modelDir, `Qwen4-35B-A3B-Uncensored-Heretic-v2-GSQ-RCO-IQ3_XXS-0000${index}-of-00002.gguf`), '');
  }
  assert.deepEqual(read(), [{ id: '128k', ctx: 131072, args: ['--kv', 'nvfp4'] }, 65536, 131072]);
});

test('under tests the engine is not offered and never starts', async () => {
  assert.equal(poly.available(), false);
  assert.deepEqual(poly.installedNames(), []);
  assert.equal(poly.isRunning(), false);
  assert.equal(await poly.sleep('test'), false);
  assert.equal(await poly.sleepIdleQwen('test'), false);
  const r = await poly.ensure({ model: 'capri-qwen4-iq2:poly' });
  assert.equal(r.ok, false);
  await assert.rejects(poly.chatTurn({ model: 'capri-qwen4-iq2:poly', messages: [] }), /PolyStrata/);
});

test('Qwen adds immediate safety guidance for CO alarms without replacing the persona', () => {
  const messages = [
    { role: 'system', content: 'Альтаир' },
    { role: 'user', content: 'Пищит датчик СО, у ребёнка болит голова' },
  ];
  const next = poly.qwenSafetyMessages(messages);
  assert.match(next[0].content, /^Альтаир[\s\S]*немедленно вывести всех на улицу[\s\S]*экстренную помощь снаружи/);
  assert.equal(messages[0].content, 'Альтаир');
  const ordinary = [{ role: 'user', content: 'Объясни, как устроен датчик света' }];
  assert.equal(poly.qwenSafetyMessages(ordinary), ordinary);
});

test('reasoning effort names pass through, off and booleans map like the Ollama worker', () => {
  assert.equal(poly.effortFor('low'), 'low');
  assert.equal(poly.effortFor('xhigh'), 'xhigh');
  assert.equal(poly.effortFor('max'), 'xhigh');
  assert.equal(poly.effortFor('false'), 'none');
  assert.equal(poly.effortFor(false), 'none');
  assert.equal(poly.effortFor(true), 'high');
  assert.equal(poly.effortFor(undefined), 'low');
});

test('catalog: three fast Qwen entries next to the Ollama one, same efforts, found by name before the qwen4 fallback', () => {
  for (const [name, id, ctx] of [
    ['capri-qwen4-iq2:poly', 'qwen4_poly', 16384],
    ['capri-qwen4-iq2:poly-32k', 'qwen4_poly32', 32768],
    ['capri-qwen4-iq2:poly-64k', 'qwen4_poly64', 65536],
  ]) {
    const e = catalog.findEntryByModelName(name);
    assert.equal(e.id, id);
    assert.equal(e.defaultCtx, ctx);
    assert.equal(e.engine, 'polystrata');
    assert.deepEqual(catalog.resolveThinkValue(name, 'off'), { trigger: 'api', value: false, enabled: false, effortId: 'false' });
    assert.equal(catalog.resolveThinkValue(name, 'medium').value, 'medium');
  }
  assert.equal(catalog.findEntryByModelName('capri-qwen4-35b-a3b:noproj').id, 'qwen4');
  const cat = catalog.buildLocalCatalog(['capri-qwen4-35b-a3b:noproj']);
  const fast = cat.models.find((m) => m.id === 'qwen4_poly');
  assert.equal(fast.selectable, false, 'not offered when the engine did not list it');
});

test('Inkling stays on Turbo unless asked for PolyStrata and our engine with token probabilities is there', async () => {
  const name = 'capri-inkling-gsq-uncensored:noproj';
  assert.equal(poly.inklingOnPoly(name), false, 'default: turbo');
  poly.setInklingEngine('polystrata');
  try {
    // under tests nothing is available, and the release engine has no logprobs: still Turbo
    assert.equal(poly.inklingOnPoly(name), false);
    assert.equal(poly.inklingOnPoly('capri-qwen4-35b-a3b:noproj'), false, 'only Inkling switches engines');
  } finally {
    poly.setInklingEngine('turbo');
  }
  assert.equal(poly.status().inklingEngine, 'turbo');
  poly.setInklingEngine('anything else');
  assert.equal(poly.status().inklingEngine, 'turbo');
});

test('pick refuses without an engine that gives token probabilities', async () => {
  if (poly.hasLogprobs()) return; // our build is on this PC: the live check covers it
  await assert.rejects(poly.pick({ model: 'capri-inkling-gsq-uncensored:noproj', messages: [] }), /вероятност/);
});
