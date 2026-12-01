'use strict';

const QWEN_MODELS = Object.freeze({
  qwen36: 'capri-qwen36-heretic:latest',
  qwen38: 'capri-qwen38-heretic:latest',
});
const BENCH_MODELS = Object.freeze({
  inkling_stock: 'capri-inkling-stock:eff02',
  inkling_heretic: 'capri-inkling-heretic:eff02',
  inkling_fixed: 'capri-inkling-stock:16k',
});
const PHONE_MODEL_KEYS = ['auto', 'e4b', '26b', ...Object.keys(QWEN_MODELS)];
const benchModelsEnabled = () => process.env.CAPRI_BENCH_MODELS === '1';
const isBenchModel = (model) => benchModelsEnabled() && Object.values(BENCH_MODELS).includes(model);
const isValidPhoneModelKey = (selection) => PHONE_MODEL_KEYS.includes(selection)
  || (benchModelsEnabled() && typeof selection === 'string' && Object.hasOwn(BENCH_MODELS, selection));
const isAuxiliaryModel = (model) => /(?:^|\/)capri-qwen3[68]-heretic(?::|$)|(?:^|\/)qwen3\.[68][^:/]*heretic/i.test(model || '');
const mobileAutoOverride = (model, fast) => isAuxiliaryModel(model) ? fast : undefined;

function resolveRequestedModel(selection, { fast, large }) {
  if (selection == null || selection === 'auto') return undefined;
  if (selection === 'e4b') return fast;
  if (selection === '26b') return large;
  if (typeof selection === 'string' && Object.hasOwn(QWEN_MODELS, selection)) return QWEN_MODELS[selection];
  if (benchModelsEnabled() && typeof selection === 'string' && Object.hasOwn(BENCH_MODELS, selection)) return BENCH_MODELS[selection];
  throw new RangeError('Выбранная модель недоступна на ПК.');
}

module.exports = {
  QWEN_MODELS,
  BENCH_MODELS,
  PHONE_MODEL_KEYS,
  isBenchModel,
  isValidPhoneModelKey,
  isAuxiliaryModel,
  mobileAutoOverride,
  resolveRequestedModel,
};
