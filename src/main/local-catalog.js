'use strict';

const polystrata = require('./polystrata');
const turbo = require('./inkling-turbo');
const { profileFor } = polystrata;
const qwenPolyContext = profileFor().ctx;
const qwenPolyHeretic = qwenPolyContext === 131072;

const LOCAL_FAMILIES = Object.freeze([
  { id: 'inkling', label: 'Inkling', subtitle: 'Thinking Machines · Основная база 256K PolyStrata', icon: 'inkling' },
  { id: 'qwen', label: 'Qwen', subtitle: 'Alibaba · Резервный воркер Qwen 4 и архив', icon: 'qwen' },
  { id: 'gemma', label: 'Gemma', subtitle: 'Google DeepMind · архив (отключены)', icon: 'gemma' },
]);

const GEMMA_EFFORTS = Object.freeze([
  { id: 'false', label: 'Выкл', shortLabel: 'Выкл' },
  { id: 'true', label: 'Вкл', shortLabel: 'Вкл' },
]);

const QWEN4_EFFORTS = Object.freeze([
  { id: 'false', label: 'Выкл', shortLabel: 'Выкл' },
  { id: 'low', label: 'Low', shortLabel: 'Low' },
  { id: 'medium', label: 'Medium', shortLabel: 'Med' },
  { id: 'high', label: 'High', shortLabel: 'High' },
  { id: 'xhigh', label: 'Extra High', shortLabel: 'XHigh' },
  { id: 'max', label: 'Max', shortLabel: 'Max' },
]);

const INKLING_EFFORTS = Object.freeze([
  { id: 'none', label: 'None (0.0)', shortLabel: 'None', numeric: 0.0 },
  { id: 'minimal', label: 'Minimal (0.1)', shortLabel: 'Min', numeric: 0.1 },
  { id: 'low', label: 'Low (0.2)', shortLabel: 'Low', numeric: 0.2 },
  { id: 'medium', label: 'Medium (0.7)', shortLabel: 'Med', numeric: 0.7 },
  { id: 'high', label: 'High (0.9)', shortLabel: 'High', numeric: 0.9 },
  { id: 'xhigh', label: 'Extra High (0.99)', shortLabel: 'XHigh', numeric: 0.99 },
]);

const DEFAULT_FAST = 'capri-e4b-stage9-v2:noproj';
const DEFAULT_LARGE = 'capri-gemma26b-heretic:noproj';
const DEFAULT_INKLING = 'capri-inkling-gsq-uncensored:noproj';

const LOCAL_MODEL_CATALOG = Object.freeze([
  {
    id: 'inkling',
    family: 'inkling',
    familyLabel: 'Inkling',
    icon: 'inkling',
    title: 'Inkling 2 Mini GSQ-RCO',
    subtitle: 'Основная база · 256K PolyStrata · шкала усилий',
    modelName: DEFAULT_INKLING,
    aliases: [
      DEFAULT_INKLING,
      'capri-inkling-gsq-uncensored:turbo',
    ],
    role: 'primary',
    defaultCtx: 65536,
    useMmap: false,
    retired: false,
    auxiliary: false,
    thinkingMode: 'effort',
    thinkTrigger: 'inkling-effort',
    defaultEffort: 'medium',
    efforts: INKLING_EFFORTS,
  },
  {
    id: 'inkling_heretic',
    family: 'inkling',
    familyLabel: 'Inkling',
    icon: 'inkling',
    title: 'Inkling 2 Mini Heretic (IQ4_XS)',
    subtitle: 'Отключена из подключений · архив 12K',
    modelName: 'capri-inkling-heretic:noproj',
    aliases: [
      'capri-inkling-heretic:noproj',
      'capri-inkling-heretic:eff02',
      'capri-inkling-heretic:16k',
      'hf.co/JoaoZaokk/Inkling-2-Mini-Heretic-GGUF:UD-Q4_K_M',
      'hf.co/kelsey1337/Inkling-2-Mini-heretic-GGUF:IQ4_XS',
      'hf.co/unsloth/Inkling-2-Mini-GGUF:UD-IQ3_XXS',
    ],
    role: 'retired',
    defaultCtx: 10240,
    useMmap: false,
    retired: true,
    auxiliary: true,
    thinkingMode: 'effort',
    thinkTrigger: 'inkling-effort',
    defaultEffort: 'low',
    efforts: INKLING_EFFORTS,
  },
  {
    id: 'qwen4',
    family: 'qwen',
    familyLabel: 'Qwen',
    icon: 'qwen',
    title: 'Qwen 4 35B-A3B',
    subtitle: 'Резервный тяжёлый воркер · 16K · mmap',
    modelName: 'capri-qwen4-35b-a3b:noproj',
    aliases: ['capri-qwen4-35b-a3b:noproj', 'qwen4:35b-a3b'],
    role: 'auxiliary',
    defaultCtx: 16384,
    useMmap: true,
    retired: false,
    auxiliary: true,
    thinkingMode: 'effort',
    thinkTrigger: 'api',
    defaultEffort: 'low',
    efforts: QWEN4_EFFORTS,
  },
  // The default profile follows the active Qwen weights; legacy IDs stay valid in saved settings.
  {
    id: 'qwen4_poly',
    family: 'qwen',
    familyLabel: 'Qwen',
    icon: 'qwen',
    title: 'Qwen 4 · быстрый',
    subtitle: qwenPolyHeretic ? 'PolyStrata Heretic v2 · 128K' : 'PolyStrata IQ2 · эксперимент · 16K',
    modelName: 'capri-qwen4-iq2:poly',
    aliases: ['capri-qwen4-iq2:poly'],
    role: 'auxiliary',
    engine: 'polystrata',
    defaultCtx: qwenPolyContext,
    useMmap: false,
    retired: false,
    auxiliary: true,
    thinkingMode: 'effort',
    thinkTrigger: 'api',
    defaultEffort: 'low',
    efforts: QWEN4_EFFORTS,
  },
  {
    id: 'qwen4_poly32',
    family: 'qwen',
    familyLabel: 'Qwen',
    icon: 'qwen',
    title: qwenPolyHeretic ? 'Qwen 4 · быстрый 64K' : 'Qwen 4 · быстрый 32K',
    subtitle: qwenPolyHeretic ? 'PolyStrata Heretic v2 · прежний ID 32K' : 'PolyStrata IQ2 · эксперимент · 32K',
    modelName: 'capri-qwen4-iq2:poly-32k',
    aliases: ['capri-qwen4-iq2:poly-32k'],
    role: 'auxiliary',
    engine: 'polystrata',
    defaultCtx: qwenPolyHeretic ? 65536 : 32768,
    useMmap: false,
    retired: false,
    auxiliary: true,
    thinkingMode: 'effort',
    thinkTrigger: 'api',
    defaultEffort: 'low',
    efforts: QWEN4_EFFORTS,
  },
  {
    id: 'qwen4_poly64',
    family: 'qwen',
    familyLabel: 'Qwen',
    icon: 'qwen',
    title: 'Qwen 4 · быстрый 64K',
    subtitle: qwenPolyHeretic ? 'PolyStrata Heretic v2 · 64K' : 'PolyStrata IQ2 · эксперимент · 64K',
    modelName: 'capri-qwen4-iq2:poly-64k',
    aliases: ['capri-qwen4-iq2:poly-64k'],
    role: 'auxiliary',
    engine: 'polystrata',
    defaultCtx: 65536,
    useMmap: false,
    retired: false,
    auxiliary: true,
    thinkingMode: 'effort',
    thinkTrigger: 'api',
    defaultEffort: 'low',
    efforts: QWEN4_EFFORTS,
  },
  {
    id: 'qwen36',
    family: 'qwen',
    familyLabel: 'Qwen',
    icon: 'qwen',
    title: 'Qwen 3.6 35B-A3B',
    subtitle: 'Отключена из подключений · архив 32K',
    modelName: 'capri-qwen36-heretic:latest',
    aliases: ['capri-qwen36-heretic:latest', 'hf.co/llmfan46/Qwen3.6-35B-A3B-uncensored-heretic-GGUF:Q4_K_S'],
    role: 'retired',
    defaultCtx: 32768,
    useMmap: false,
    retired: true,
    auxiliary: true,
    thinkingMode: 'binary',
    thinkTrigger: 'api',
    defaultEffort: 'false',
    efforts: GEMMA_EFFORTS,
  },
  {
    id: 'qwen38',
    family: 'qwen',
    familyLabel: 'Qwen',
    icon: 'qwen',
    title: 'Qwen 3.8 27B',
    subtitle: 'Отключена из подключений · архив 16K',
    modelName: 'capri-qwen38-heretic:latest',
    aliases: ['capri-qwen38-heretic:latest', 'hf.co/ajgazin/Qwen3.8-27B-Heretic-Dynamic-GGUF:UD-Q4_K_XL'],
    role: 'retired',
    defaultCtx: 16384,
    useMmap: false,
    retired: true,
    auxiliary: true,
    thinkingMode: 'binary',
    thinkTrigger: 'api',
    defaultEffort: 'false',
    efforts: GEMMA_EFFORTS,
  },
  {
    id: 'e4b',
    family: 'gemma',
    familyLabel: 'Gemma',
    icon: 'gemma',
    title: 'Gemma 4 E4B',
    subtitle: 'Отключена из подключений · архив 32K',
    modelName: DEFAULT_FAST,
    aliases: [
      DEFAULT_FAST,
      'capri-e4b-stage9-v2:latest',
      'hf.co/llmfan46/gemma-4-E4B-it-uncensored-heretic-GGUF:Q4_K_M',
    ],
    role: 'retired',
    defaultCtx: 32768,
    useMmap: false,
    retired: true,
    auxiliary: false,
    thinkingMode: 'binary',
    thinkTrigger: 'gemma-token',
    defaultEffort: 'false',
    efforts: GEMMA_EFFORTS,
  },
  {
    id: '26b',
    family: 'gemma',
    familyLabel: 'Gemma',
    icon: 'gemma',
    title: 'Gemma 4 26B (MoE) A4B',
    subtitle: 'Отключена из подключений · архив 32K',
    modelName: DEFAULT_LARGE,
    aliases: [
      DEFAULT_LARGE,
      'hf.co/llmfan46/gemma-4-26B-A4B-it-qat-q4_0-uncensored-heretic-GGUF:Q4_0',
      'gemma4:26b-a4b-it-qat',
    ],
    role: 'retired',
    defaultCtx: 32768,
    useMmap: false,
    retired: true,
    auxiliary: false,
    thinkingMode: 'binary',
    thinkTrigger: 'gemma-token',
    defaultEffort: 'false',
    efforts: GEMMA_EFFORTS,
  },
]);

function normalizeName(name) {
  return String(name || '').trim().toLowerCase();
}

function findEntryById(id) {
  if (typeof id !== 'string') return null;
  return LOCAL_MODEL_CATALOG.find((item) => item.id === id) || null;
}

function findEntryByModelName(modelName) {
  const norm = normalizeName(modelName);
  if (!norm) return null;
  for (const item of LOCAL_MODEL_CATALOG) {
    if (normalizeName(item.modelName) === norm) return item;
    if (item.aliases.some((alias) => normalizeName(alias) === norm)) return item;
  }
  if (/qwen4-iq2:poly-64k/i.test(norm)) return findEntryById('qwen4_poly64');
  if (/qwen4-iq2:poly-32k/i.test(norm)) return findEntryById('qwen4_poly32');
  if (/qwen4-iq2:poly/i.test(norm)) return findEntryById('qwen4_poly');
  if (/qwen4/i.test(norm)) return findEntryById('qwen4');
  if (/inkling.*heretic|unsloth\/inkling/i.test(norm)) return findEntryById('inkling_heretic');
  if (/inkling/i.test(norm)) return findEntryById('inkling');
  if (/(?:^|\/)capri-qwen36-heretic|qwen3\.6/i.test(norm)) return findEntryById('qwen36');
  if (/(?:^|\/)capri-qwen38-heretic|qwen3\.8/i.test(norm)) return findEntryById('qwen38');
  if (/gemma-?4.*26b|26b.*gemma|capri-gemma26b/i.test(norm)) return findEntryById('26b');
  if (/capri-e4b|gemma-?4.*e4b/i.test(norm)) return findEntryById('e4b');
  return null;
}

function pickInstalledModelName(entry, installed = [], { fast, large } = {}) {
  if (!entry) return null;
  const list = Array.isArray(installed) ? installed : [];
  const lowerMap = new Map(list.map((m) => [normalizeName(m), m]));
  if (entry.role === 'fast' && fast) {
    if (!list.length || lowerMap.has(normalizeName(fast))) return fast;
  }
  if (entry.role === 'large' && large) {
    if (!list.length || lowerMap.has(normalizeName(large))) return large;
  }
  for (const candidate of [entry.modelName, ...entry.aliases]) {
    const hit = lowerMap.get(normalizeName(candidate));
    if (hit) return hit;
  }
  return null;
}

function runtimeInklingProfile(model, { poly = polystrata, inklingTurbo = turbo } = {}) {
  if (poly.inklingOnPoly(model)) return { ctx: poly.inklingContext(), engine: 'PolyStrata' };
  if (inklingTurbo.isTargetModel(model) && inklingTurbo.available()) {
    return { ctx: inklingTurbo.resolveProfile().ctx, engine: 'Turbo' };
  }
  return null;
}

function buildLocalCatalog(installedModels = [], {
  fast = DEFAULT_FAST, large = DEFAULT_LARGE, poly = polystrata, inklingTurbo = turbo,
} = {}) {
  const installedList = Array.isArray(installedModels) ? installedModels : [];
  const hasSnapshot = installedList.length > 0;
  const inkling = runtimeInklingProfile(DEFAULT_INKLING, { poly, inklingTurbo });
  const fastLabel = inkling ? 'Inkling ' + (inkling.ctx / 1024) + 'K ' + inkling.engine : 'Inkling';
  const largeProfile = poly.isTargetModel(large) && poly.available('qwen') ? poly.profileFor(large) : null;
  const qwenLabel = 'Qwen 4' + (largeProfile ? ' ' + (largeProfile.ctx / 1024) + 'K' : '');
  const models = LOCAL_MODEL_CATALOG.map((entry) => {
    const resolvedName = entry.role === 'fast'
      ? (fast || entry.modelName)
      : entry.role === 'large'
        ? (large || entry.modelName)
        : (pickInstalledModelName(entry, installedList) || entry.modelName);
    const installed = entry.retired
      ? false
      : hasSnapshot
        ? Boolean(pickInstalledModelName(entry, installedList, { fast, large }))
        : (entry.id === 'inkling' || entry.id === 'qwen4');
    const selectable = Boolean(installed && !entry.retired);
    const inklingProfile = entry.id === 'inkling' ? runtimeInklingProfile(resolvedName, { poly, inklingTurbo }) : null;
    return {
      id: entry.id,
      family: entry.family,
      familyLabel: entry.familyLabel,
      icon: entry.icon,
      title: entry.title,
      subtitle: selectable
        ? (entry.id === 'inkling'
          ? 'Основная база' + (inklingProfile ? ' · ' + (inklingProfile.ctx / 1024) + 'K ' + inklingProfile.engine : '')
          : entry.subtitle)
        : (entry.retired ? entry.subtitle : 'Не установлена на ПК'),
      modelName: resolvedName,
      defaultCtx: inklingProfile?.ctx || entry.defaultCtx,
      useMmap: entry.useMmap,
      installed,
      retired: entry.retired,
      selectable,
      thinkingMode: entry.thinkingMode,
      defaultEffort: entry.defaultEffort,
      efforts: entry.efforts.map(({ id, label, shortLabel }) => ({ id, label, shortLabel })),
    };
  });
  const families = LOCAL_FAMILIES.map((fam) => {
    const items = models.filter((m) => m.family === fam.id);
    return {
      ...fam,
      ...(fam.id === 'inkling' && { subtitle: 'Thinking Machines · ' + fastLabel }),
      selectableCount: items.filter((m) => m.selectable).length,
      models: items,
    };
  });
  return {
    auto: {
      id: 'auto',
      title: 'Авто · мозг Альтаир',
      subtitle: 'База: ' + fastLabel + ' + воркер ' + qwenLabel,
      thinkingMode: 'none',
      efforts: [],
    },
    families,
    models,
  };
}

const isQwen4 = (entry) => /^qwen4(?:_poly(?:32|64)?)?$/.test(entry?.id || '');

function normalizeEffortForEntry(entry, rawEffort) {
  if (!entry || entry.thinkingMode === 'none') return null;
  const val = String(rawEffort ?? '').trim().toLowerCase();
  if (!val) return entry.defaultEffort;
  if (entry.thinkingMode === 'binary') {
    if (['true', 'on', '1', 'yes', 'low', 'medium', 'high', 'xhigh', 'max'].includes(val)) return 'true';
    if (['false', 'off', '0', 'no', 'none'].includes(val)) return 'false';
    return null;
  }
  const match = entry.efforts.find((e) => e.id === val);
  if (match) return match.id;
  if (isQwen4(entry) && val === 'off') return 'false';
  if (isQwen4(entry) && val === 'none') return 'false';
  if ((entry.id === 'inkling' || entry.id === 'inkling_heretic') && (val === 'false' || val === 'off' || val === '0')) return 'none';
  if ((entry.id === 'inkling' || entry.id === 'inkling_heretic') && val === 'max') return 'xhigh';
  return null;
}

function resolveThinkValue(modelName, effort) {
  const entry = findEntryByModelName(modelName);
  if (!entry) return undefined;
  const normalized = normalizeEffortForEntry(entry, effort);
  if (!normalized) return undefined;
  if (entry.id === 'e4b' || entry.id === '26b') {
    return { trigger: 'gemma-token', value: normalized === 'true', enabled: normalized === 'true', effortId: normalized };
  }
  if (isQwen4(entry)) {
    return {
      trigger: 'api',
      value: normalized === 'false' ? false : normalized,
      enabled: normalized !== 'false',
      effortId: normalized,
    };
  }
  if (entry.id === 'inkling' || entry.id === 'inkling_heretic') {
    const spec = entry.efforts.find((e) => e.id === normalized) || entry.efforts[2];
    return {
      trigger: 'inkling-effort',
      value: spec.numeric,
      enabled: spec.numeric > 0,
      effortId: spec.id,
    };
  }
  return undefined;
}

module.exports = {
  LOCAL_FAMILIES,
  LOCAL_MODEL_CATALOG,
  GEMMA_EFFORTS,
  QWEN4_EFFORTS,
  INKLING_EFFORTS,
  findEntryById,
  findEntryByModelName,
  pickInstalledModelName,
  buildLocalCatalog,
  runtimeInklingProfile,
  normalizeEffortForEntry,
  resolveThinkValue,
};
