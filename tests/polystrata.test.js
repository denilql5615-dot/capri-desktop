'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const poly = require('../src/main/polystrata');
const catalog = require('../src/main/local-catalog');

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

test('under tests the engine is not offered and never starts', async () => {
  assert.equal(poly.available(), false);
  assert.deepEqual(poly.installedNames(), []);
  assert.equal(poly.isRunning(), false);
  assert.equal(await poly.sleep('test'), false);
  const r = await poly.ensure({ model: 'capri-qwen4-iq2:poly' });
  assert.equal(r.ok, false);
  await assert.rejects(poly.chatTurn({ model: 'capri-qwen4-iq2:poly', messages: [] }), /PolyStrata/);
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
