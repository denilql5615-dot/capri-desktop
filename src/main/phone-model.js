'use strict';

const { findEntryById, pickInstalledModelName } = require('./local-catalog');

const QWEN_MODELS = Object.freeze({
  qwen4: 'capri-qwen4-35b-a3b:noproj',
});
const INKLING_MODELS = Object.freeze({
  inkling: 'capri-inkling-gsq-uncensored:noproj',
});
const BENCH_MODELS = Object.freeze({
  e4b: 'capri-e4b-stage9-v2:noproj',
  '26b': 'capri-gemma26b-heretic:noproj',
  inkling_gsq_base: 'capri-inkling-gsq-base:noproj',
  inkling_gsq_uncensored: 'capri-inkling-gsq-uncensored:noproj',
  inkling_heretic: 'capri-inkling-heretic:noproj',
});
// qwen4_poly*: the fast Qwen 4 on PolyStrata (polystrata.js), offered only while its engine is installed
const POLY_KEYS = Object.freeze(['qwen4_poly', 'qwen4_poly32', 'qwen4_poly64']);
const PHONE_MODEL_KEYS = Object.freeze(['auto', 'e4b', '26b', 'qwen4', 'inkling', ...POLY_KEYS]);

const benchModelsEnabled = () => process.env.CAPRI_BENCH_MODELS === '1';
const isBenchModel = (model) => Object.values(BENCH_MODELS).includes(String(model || ''));
const isValidPhoneModelKey = (key) => PHONE_MODEL_KEYS.includes(key)
  || (benchModelsEnabled() && Object.prototype.hasOwnProperty.call(BENCH_MODELS, key));

const isAuxiliaryModel = (model) => /(?:^|\/)(?:(?:capri-)?qwen4(?:[-:]|$)|capri-inkling-heretic|.*inkling.*heretic|capri-inkling-gsq-base|capri-qwen3[68]-heretic(?::|$)|qwen3\.[68][^:/]*heretic)/i.test(model || '');
const mobileAutoOverride = (model, fast) => (isAuxiliaryModel(model) ? fast : undefined);

function resolveRequestedModel(selection, { fast, large, installed = [] } = {}) {
  if (selection == null || selection === 'auto') return undefined;
  // Legacy wire keys from older mobile APKs map seamlessly to active fast (Inkling 64K) / large (Qwen 4).
  if (selection === 'e4b') return fast;
  if (selection === '26b') return large;
  if (benchModelsEnabled() && Object.prototype.hasOwnProperty.call(BENCH_MODELS, selection)) {
    return BENCH_MODELS[selection];
  }
  if (POLY_KEYS.includes(selection)) {
    const entry = findEntryById(selection);
    const name = entry && pickInstalledModelName(entry, installed);
    if (!name) throw new RangeError('Быстрый Qwen 4 (PolyStrata) не установлен на ПК.');
    return name;
  }
  if (selection === 'qwen4' || selection === 'inkling') {
    const entry = findEntryById(selection);
    if (!entry || entry.retired) throw new RangeError('Выбранная модель недоступна на ПК.');
    return pickInstalledModelName(entry, installed) || entry.modelName;
  }
  throw new RangeError('Выбранная модель недоступна на ПК.');
}

module.exports = {
  QWEN_MODELS,
  INKLING_MODELS,
  BENCH_MODELS,
  PHONE_MODEL_KEYS,
  isBenchModel,
  isValidPhoneModelKey,
  isAuxiliaryModel,
  mobileAutoOverride,
  resolveRequestedModel,
};
