'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { isAuxiliaryModel, mobileAutoOverride, resolveRequestedModel } = require('../src/main/phone-model');
const { buildLocalCatalog, resolveThinkValue } = require('../src/main/local-catalog');

const MODELS = Object.freeze({
  fast: 'capri-e4b-stage9-v2:latest',
  large: 'hf.co/llmfan46/gemma-4-26B-A4B-it-qat-q4_0-uncensored-heretic-GGUF:Q4_0',
});

test('resolveRequestedModel returns undefined for auto, null, and undefined', () => {
  assert.equal(resolveRequestedModel(null, MODELS), undefined);
  assert.equal(resolveRequestedModel(undefined, MODELS), undefined);
  assert.equal(resolveRequestedModel('auto', MODELS), undefined);
});

test('resolveRequestedModel maps legacy wire keys e4b/26b to active fast/large and rejects retired qwen36/qwen38/inkling_heretic', () => {
  assert.equal(resolveRequestedModel('e4b', MODELS), MODELS.fast);
  assert.equal(resolveRequestedModel('26b', MODELS), MODELS.large);
  for (const retired of ['inkling_heretic', 'qwen36', 'qwen38']) {
    assert.throws(() => resolveRequestedModel(retired, MODELS), { name: 'RangeError' });
  }
});

test('resolveRequestedModel supports active inkling (GSQ-RCO) and qwen4 while disabling retired models', () => {
  assert.equal(resolveRequestedModel('qwen4', MODELS), 'capri-qwen4-35b-a3b:noproj');
  assert.equal(resolveRequestedModel('inkling', MODELS), 'capri-inkling-gsq-uncensored:noproj');
  assert.equal(resolveRequestedModel('qwen4', { ...MODELS, installed: ['qwen4:35b-a3b'] }), 'qwen4:35b-a3b');
  assert.equal(isAuxiliaryModel('capri-qwen4-35b-a3b:noproj'), true);
  assert.equal(isAuxiliaryModel('qwen4:35b-a3b'), true);
  // Inkling GSQ-RCO is now the primary base (not auxiliary); old Inkling Heretic stays auxiliary.
  assert.equal(isAuxiliaryModel('capri-inkling-gsq-uncensored:noproj'), false);
  assert.equal(isAuxiliaryModel('capri-inkling-heretic:noproj'), true);
  assert.equal(isAuxiliaryModel('capri-qwen36-heretic:latest'), true);
  assert.equal(isAuxiliaryModel('capri-qwen38-heretic:latest'), true);
  assert.equal(isAuxiliaryModel(MODELS.fast), false);
});

test('resolveRequestedModel picks installed inkling turbo alias when present', () => {
  const resolved = resolveRequestedModel('inkling', {
    ...MODELS,
    installed: [MODELS.fast, 'capri-inkling-gsq-uncensored:turbo'],
  });
  assert.equal(resolved, 'capri-inkling-gsq-uncensored:turbo');
});

test('mobile Auto overrides auxiliary Qwen selections back to fast fallback while keeping primary Inkling', () => {
  const qwenChat = resolveRequestedModel('qwen4', MODELS);
  assert.equal(mobileAutoOverride(qwenChat, MODELS.fast), MODELS.fast);
  const inklingChat = resolveRequestedModel('inkling', MODELS);
  assert.equal(mobileAutoOverride(inklingChat, MODELS.fast), undefined);
  assert.equal(mobileAutoOverride('capri-qwen36-heretic:latest', MODELS.fast), MODELS.fast);
  assert.equal(mobileAutoOverride(MODELS.fast, MODELS.fast), undefined);
  assert.equal(mobileAutoOverride(MODELS.large, MODELS.fast), undefined);
});

test('buildLocalCatalog marks only active Inkling GSQ-RCO and Qwen 4 selectable, and all Gemma/old Inkling/old Qwen retired', () => {
  const cat = buildLocalCatalog([
    MODELS.fast,
    MODELS.large,
    'capri-inkling-gsq-uncensored:noproj',
    'capri-inkling-heretic:noproj',
    'qwen4:35b-a3b',
    'capri-qwen36-heretic:latest',
    'capri-qwen38-heretic:latest',
  ]);
  const byId = Object.fromEntries(cat.models.map((m) => [m.id, m]));
  assert.equal(byId.inkling.selectable, true);
  assert.equal(byId.inkling.retired, false);
  assert.equal(byId.qwen4.selectable, true);
  assert.equal(byId.qwen4.retired, false);
  // All retired models stay non-selectable even if blobs are still on disk.
  for (const id of ['e4b', '26b', 'inkling_heretic', 'qwen36', 'qwen38']) {
    assert.equal(byId[id].retired, true, `${id} should be retired`);
    assert.equal(byId[id].selectable, false, `${id} should not be selectable`);
  }
});

test('resolveThinkValue maps Gemma binary, Qwen4 6-level, and Inkling continuous effort', () => {
  assert.deepEqual(resolveThinkValue(MODELS.fast, 'true'), {
    trigger: 'gemma-token', value: true, enabled: true, effortId: 'true',
  });
  assert.deepEqual(resolveThinkValue(MODELS.fast, 'false'), {
    trigger: 'gemma-token', value: false, enabled: false, effortId: 'false',
  });
  assert.deepEqual(resolveThinkValue(MODELS.large, 'true'), {
    trigger: 'gemma-token', value: true, enabled: true, effortId: 'true',
  });
  assert.deepEqual(resolveThinkValue('qwen4:35b-a3b', 'xhigh'), {
    trigger: 'api', value: 'xhigh', enabled: true, effortId: 'xhigh',
  });
  assert.deepEqual(resolveThinkValue('qwen4:35b-a3b', 'false'), {
    trigger: 'api', value: false, enabled: false, effortId: 'false',
  });
  assert.deepEqual(resolveThinkValue('capri-inkling-heretic:eff02', 'high'), {
    trigger: 'inkling-effort', value: 0.9, enabled: true, effortId: 'high',
  });
});

test('resolveRequestedModel throws RangeError for unsupported selection values', () => {
  const invalidInputs = ['', 'AUTO', 'E4B', '26B', '70b', 'gpt-4', 'default', 42, {}, []];
  for (const invalid of invalidInputs) {
    assert.throws(() => resolveRequestedModel(invalid, MODELS), { name: 'RangeError' });
  }
});
