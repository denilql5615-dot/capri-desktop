'use strict';

const { FAST, MAIN, VISION } = require('./brains');
const { isAuxiliaryModel } = require('./phone-model');
const { findEntryById, findEntryByModelName, runtimeInklingProfile } = require('./local-catalog');
const ollama = require('./ollama');
const polystrata = require('./polystrata');
const turbo = require('./inkling-turbo');

// Local Ollama context defaults (Вариант Б). Single source of truth for main.js and phone telemetry,
// easy to adjust after live RAM/VRAM measurements.
const LOCAL_CONTEXT_DEFAULTS = Object.freeze({
  fast: ollama.INKLING_DEFAULT_CTX || 65536,
  main: ollama.QWEN4_DEFAULT_CTX || 16384,
  qwen4: ollama.QWEN4_DEFAULT_CTX || 16384,
  inkling: ollama.INKLING_DEFAULT_CTX || 65536,
  qwen36: ollama.QWEN36_DEFAULT_CTX || 32768,
  aux: ollama.AUX_DEFAULT_CTX || 16384,
  vision: 2048,
});

// Verified context windows:
// - Local Ollama: configured num_ctx under Вариант Б (live ollama.ctxFor(model) overrides at runtime).
// - Codex: ~/.codex/models_cache.json (gpt-6.2-sol=500000, gpt-6.2-astra=272000, gpt-6.1-terra=500000).
// - Claude 5.5 CLI (claude.exe v2.1.321 registry): native_1m=true, context.window=1000000 for opus/sonnet/haiku 5.5.
// - Antigravity: Gemini 4 / 3.8 Flash / Orchestrator = 1048576 (1M), Claude 5.5 Vertex = 1000000.
// - Gemini Web: 1048576 (1M).
const CONTEXT_LIMITS = Object.freeze({
  // Local aliases & full Ollama model names
  auto: LOCAL_CONTEXT_DEFAULTS.fast,
  e4b: 32768,
  '26b': 32768,
  qwen4: LOCAL_CONTEXT_DEFAULTS.qwen4,
  inkling: LOCAL_CONTEXT_DEFAULTS.inkling,
  qwen36: LOCAL_CONTEXT_DEFAULTS.qwen36,
  qwen38: LOCAL_CONTEXT_DEFAULTS.aux,
  [FAST]: LOCAL_CONTEXT_DEFAULTS.fast,
  'capri-e4b-stage9-v2:latest': 32768,
  'capri-e4b-stage9-v2:noproj': 32768,
  [MAIN]: LOCAL_CONTEXT_DEFAULTS.main,
  'capri-gemma26b-heretic:noproj': 32768,
  'hf.co/llmfan46/gemma-4-26B-A4B-it-qat-q4_0-uncensored-heretic-GGUF:Q4_0': 32768,
  [VISION]: LOCAL_CONTEXT_DEFAULTS.vision,
  'capri-qwen4-35b-a3b:noproj': LOCAL_CONTEXT_DEFAULTS.qwen4,
  'qwen4:35b-a3b': LOCAL_CONTEXT_DEFAULTS.qwen4,
  'capri-inkling-gsq-uncensored:noproj': LOCAL_CONTEXT_DEFAULTS.inkling,
  'capri-inkling-gsq-uncensored:turbo': LOCAL_CONTEXT_DEFAULTS.inkling,
  'capri-inkling-heretic:noproj': 10240,
  'capri-inkling-heretic:eff02': 10240,
  'capri-qwen36-heretic:latest': LOCAL_CONTEXT_DEFAULTS.qwen36,
  'capri-qwen38-heretic:latest': LOCAL_CONTEXT_DEFAULTS.aux,

  // Codex (~/.codex/models_cache.json)
  codex: 500000,
  'gpt-6.2-sol': 500000,
  'gpt-6.2-astra': 272000,
  'gpt-6.1-terra': 500000,
  'gpt-6.1-sol': 500000,

  // Claude 5.5 CLI (native 1M in Claude Code 2.1.321)
  claude: 1000000,
  opus: 1000000,
  sonnet: 1000000,
  haiku: 1000000,
  'claude-opus-5-5': 1000000,
  'claude-sonnet-5-5': 1000000,
  'claude-haiku-5-5': 1000000,

  // Antigravity (Gemini + Claude 5.5 Vertex reserve)
  'gemini-4-carbon-low': 1048576,
  'gemini-4-carbon-medium': 1048576,
  'gemini-4-carbon-high': 1048576,
  'gemini-4-neon-low': 1048576,
  'gemini-4-neon-medium': 1048576,
  'gemini-4-neon-high': 1048576,
  'gemini-4-neon-xhigh': 1048576,
  'gemini-4-argon-low': 1048576,
  'gemini-4-argon-medium': 1048576,
  'gemini-4-argon-high': 1048576,
  'gemini-4-hydrogen-low': 1048576,
  'gemini-4-hydrogen-medium': 1048576,
  'gemini-4-hydrogen-high': 1048576,
  'gemini-4-hydrogen-xhigh': 1048576,
  'gemini-3.8-flash-low': 1048576,
  'gemini-3.8-flash-medium': 1048576,
  'gemini-3.8-flash-high': 1048576,
  'gemini-pro-orchestrator-neon': 1048576,
  'gemini-pro-orchestrator-g1-pro': 1048576,
  'claude-opus-5-5-low': 1000000,
  'claude-opus-5-5-medium': 1000000,
  'claude-opus-5-5-high': 1000000,
  'claude-sonnet-5-5-low': 1000000,
  'claude-sonnet-5-5-medium': 1000000,
  'claude-sonnet-5-5-high': 1000000,
  'orchestrator-claude-opus': 1000000,

  // Gemini Web
  'gemini-web-neon': 1048576,
  'gemini-web-hydrogen': 1048576,
  'gemini-4-neon': 1048576,
  'gemini-4-hydrogen': 1048576,
});

const LOCAL_ALIAS_TO_MODEL = Object.freeze({
  auto: FAST,
  e4b: FAST,
  '26b': MAIN,
  qwen4: 'capri-qwen4-35b-a3b:noproj',
  inkling: 'capri-inkling-gsq-uncensored:noproj',
  qwen36: 'capri-qwen36-heretic:latest',
  qwen38: 'capri-qwen38-heretic:latest',
});

const CYRILLIC_RE = /[а-яёА-ЯЁ]/g;
const CODE_SYMBOL_RE = /[{}[\]();:=<>+\-*/\\|&^%$#@!~`"']/g;

function toNonNegInt(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : null;
}

function toPosInt(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : null;
}

/**
 * Estimates token count for mixed Cyrillic, Latin, and code text.
 * ~3.2 chars/token for Cyrillic, ~2.6 chars/token for code symbols, ~4.0 chars/token for Latin/digits/spaces.
 */
function estimateTokens(text) {
  if (text == null) return 0;
  const str = typeof text === 'string' ? text : String(text);
  if (!str.length) return 0;
  const cyrillic = (str.match(CYRILLIC_RE) || []).length;
  const codeSymbols = (str.match(CODE_SYMBOL_RE) || []).length;
  const rest = Math.max(0, str.length - cyrillic - codeSymbols);
  return Math.max(1, Math.ceil((cyrillic / 3.2) + (codeSymbols / 2.6) + (rest / 4.0)));
}

const POLY_QWEN_KEYS = ['qwen4_poly', 'qwen4_poly32', 'qwen4_poly64'];

function runtimeLocalContext(model, { poly = polystrata, inklingTurbo = turbo } = {}) {
  const localModel = ['auto', 'inkling'].includes(model) ? FAST : model;
  // Follow the same engine order as ollama.chatTurn. This is profile metadata only:
  // do not warm/start an engine just because a phone has opened its context HUD.
  if (poly.isTargetModel(localModel) && poly.available('qwen')) return toPosInt(poly.profileFor(localModel)?.ctx);
  return toPosInt(runtimeInklingProfile(localModel, { poly, inklingTurbo })?.ctx);
}

function resolveContextLimit(model, provider = '', { ctxFor = ollama.ctxFor, poly = polystrata, inklingTurbo = turbo } = {}) {
  const raw = typeof model === 'string' ? model.trim() : '';
  const mappedLocal = Object.hasOwn(LOCAL_ALIAS_TO_MODEL, raw) ? LOCAL_ALIAS_TO_MODEL[raw] : raw;
  const prov = String(provider || '').toLowerCase();
  if (!prov || prov === 'ollama' || prov === 'local') {
    const polyModel = POLY_QWEN_KEYS.includes(raw) ? findEntryById(raw)?.modelName : raw;
    const runtime = runtimeLocalContext(polyModel || raw, { poly, inklingTurbo });
    if (runtime) return runtime;
  }

  if (mappedLocal && typeof ctxFor === 'function') {
    const live = toPosInt(ctxFor(mappedLocal));
    if (live) return live;
  }
  if (raw && Object.hasOwn(CONTEXT_LIMITS, raw)) return CONTEXT_LIMITS[raw];
  if (mappedLocal && Object.hasOwn(CONTEXT_LIMITS, mappedLocal)) return CONTEXT_LIMITS[mappedLocal];
  if (raw && isAuxiliaryModel(raw)) return LOCAL_CONTEXT_DEFAULTS.aux;

  const lower = raw.toLowerCase();
  if (lower.startsWith('gemini-')) return 1048576;
  if (/^claude-(?:opus|sonnet|haiku)-5-5(?:-|$)/.test(lower)) return 1000000;
  if (lower.startsWith('claude-')) return 200000;
  if (lower === 'gpt-6.2-astra' || lower === 'gpt-6-astra') return 272000;
  if (lower.startsWith('gpt-6.2-') || lower.startsWith('gpt-6.1-')) return 500000;

  if (prov === 'codex') return CONTEXT_LIMITS.codex;
  if (prov === 'claude') return CONTEXT_LIMITS.claude;
  if (prov === 'gemini' || prov === 'gemini-web') return 1048576;
  return LOCAL_CONTEXT_DEFAULTS.fast;
}

function getContextLimits({ ctxFor = ollama.ctxFor, poly = polystrata, inklingTurbo = turbo } = {}) {
  const limits = { ...CONTEXT_LIMITS };
  if (typeof ctxFor === 'function') {
    const fastLive = toPosInt(ctxFor(FAST));
    const mainLive = toPosInt(ctxFor(MAIN));
    const e4bLive = toPosInt(ctxFor('capri-e4b-stage9-v2:noproj')) || toPosInt(ctxFor('capri-e4b-stage9-v2:latest'));
    const g26Live = toPosInt(ctxFor('capri-gemma26b-heretic:noproj')) || toPosInt(ctxFor('hf.co/llmfan46/gemma-4-26B-A4B-it-qat-q4_0-uncensored-heretic-GGUF:Q4_0'));
    const qwen4Live = toPosInt(ctxFor('capri-qwen4-35b-a3b:noproj')) || toPosInt(ctxFor('qwen4:35b-a3b'));
    const inklingLive = toPosInt(ctxFor('capri-inkling-gsq-uncensored:noproj')) || toPosInt(ctxFor('capri-inkling-gsq-uncensored:turbo'));
    const qwen36Live = toPosInt(ctxFor('capri-qwen36-heretic:latest'));
    const qwen38Live = toPosInt(ctxFor('capri-qwen38-heretic:latest'));
    if (fastLive) {
      limits.auto = fastLive;
      limits.e4b = fastLive;
      limits.inkling = fastLive;
      limits[FAST] = fastLive;
    }
    if (mainLive) {
      limits['26b'] = mainLive;
      limits.qwen4 = mainLive;
      limits[MAIN] = mainLive;
    }
    if (e4bLive) {
      limits['capri-e4b-stage9-v2:latest'] = e4bLive;
      limits['capri-e4b-stage9-v2:noproj'] = e4bLive;
    }
    if (g26Live) {
      limits['capri-gemma26b-heretic:noproj'] = g26Live;
      limits['hf.co/llmfan46/gemma-4-26B-A4B-it-qat-q4_0-uncensored-heretic-GGUF:Q4_0'] = g26Live;
    }
    if (qwen4Live) {
      limits.qwen4 = qwen4Live;
      limits['capri-qwen4-35b-a3b:noproj'] = qwen4Live;
      limits['qwen4:35b-a3b'] = qwen4Live;
    }
    if (inklingLive) {
      limits.inkling = inklingLive;
      limits['capri-inkling-gsq-uncensored:noproj'] = inklingLive;
      limits['capri-inkling-gsq-uncensored:turbo'] = inklingLive;
    }
    if (qwen36Live) {
      limits.qwen36 = qwen36Live;
      limits['capri-qwen36-heretic:latest'] = qwen36Live;
    }
    if (qwen38Live) {
      limits.qwen38 = qwen38Live;
      limits['capri-qwen38-heretic:latest'] = qwen38Live;
    }
  }
  // The actual wire key and engine tag determine the window; for example, the
  // explicit Ollama qwen4 selection is not the Auto router's PolyStrata worker.
  for (const key of ['auto', 'inkling', FAST, 'capri-inkling-gsq-uncensored:turbo']) {
    const runtime = runtimeLocalContext(key, { poly, inklingTurbo });
    if (runtime) limits[key] = runtime;
  }
  const installed = new Set(poly.installedNames());
  for (const key of POLY_QWEN_KEYS) {
    const name = findEntryById(key)?.modelName;
    if (!name || !installed.has(name)) continue;
    const runtime = runtimeLocalContext(name, { poly, inklingTurbo });
    if (runtime) {
      limits[key] = runtime;
      limits[name] = runtime;
      if (key === 'qwen4_poly' && runtime === 131072) limits.analyst = runtime;
    }
  }
  return limits;
}

function estimateMessagesTokens(messages, includeSystemInMessages = false) {
  if (!Array.isArray(messages) || !messages.length) return { messagesTokens: 0, systemTokens: 0 };
  let messagesTokens = 0;
  let systemTokens = 0;
  for (const m of messages) {
    if (!m || typeof m !== 'object') continue;
    const textTokens = estimateTokens(typeof m.content === 'string' ? m.content : '');
    const imageTokens = Array.isArray(m.images) ? m.images.length * 256 : 0;
    const total = textTokens + imageTokens + (textTokens > 0 || imageTokens > 0 ? 4 : 0);
    if (m.role === 'system') {
      if (includeSystemInMessages) systemTokens += total;
    } else {
      messagesTokens += total;
    }
  }
  return { messagesTokens, systemTokens };
}

function scaleBreakdown(rawCounts, targetTotal) {
  const keys = ['messages', 'systemPrompt', 'skills', 'memory', 'tools'];
  const estTotal = keys.reduce((sum, k) => sum + rawCounts[k], 0);
  if (targetTotal <= 0) {
    return { messages: 0, systemPrompt: 0, skills: 0, memory: 0, tools: 0 };
  }
  if (estTotal <= 0) {
    return { messages: targetTotal, systemPrompt: 0, skills: 0, memory: 0, tools: 0 };
  }
  const scaled = {};
  const remainders = [];
  let assigned = 0;
  for (const k of keys) {
    const exact = (rawCounts[k] / estTotal) * targetTotal;
    const floored = Math.floor(exact);
    scaled[k] = floored;
    assigned += floored;
    remainders.push({ k, frac: exact - floored, weight: rawCounts[k] });
  }
  let left = targetTotal - assigned;
  remainders.sort((a, b) => b.frac - a.frac || b.weight - a.weight);
  for (let i = 0; left > 0 && i < remainders.length; i++, left--) {
    scaled[remainders[i].k] += 1;
  }
  return scaled;
}

function buildContextStats({
  model = '',
  provider = '',
  maxTokens = null,
  systemPrompt = '',
  skillsText = '',
  memoryText = '',
  toolsText = '',
  messages = [],
  actualPromptTokens = null,
  actualEvalTokens = null,
  actualBaseTokens = null,
  actualEstimated = false,
  ctxFor = ollama.ctxFor,
} = {}) {
  const resolvedMax = toPosInt(maxTokens) || resolveContextLimit(model, provider, { ctxFor });
  const explicitSystem = typeof systemPrompt === 'string' && systemPrompt.length > 0;
  const msgEst = estimateMessagesTokens(messages, !explicitSystem);
  const rawCounts = {
    messages: msgEst.messagesTokens,
    systemPrompt: explicitSystem ? estimateTokens(systemPrompt) : msgEst.systemTokens,
    skills: estimateTokens(skillsText),
    memory: estimateTokens(memoryText),
    tools: estimateTokens(toolsText),
  };

  const promptActual = toNonNegInt(actualPromptTokens);
  const evalActual = toNonNegInt(actualEvalTokens);
  const hasActual = (promptActual !== null && promptActual > 0) || (evalActual !== null && evalActual > 0);

  let usedTokens;
  let source;
  let parts;
  // An agent CLI's window holds its own system prompt, tools and skills that Capri never sees, so her
  // texts can't split it: only what the agent reports. Start = its first call of this answer, work = the rest.
  // (an API chat is all Capri's own text, so that one still splits by her texts)
  const cloud = hasActual && (actualBaseTokens != null || actualEstimated === true);
  if (cloud) {
    usedTokens = (promptActual || 0) + (evalActual || 0);
    source = actualEstimated ? 'estimated' : 'actual';
    const base = Math.min(toNonNegInt(actualBaseTokens) || 0, usedTokens);
    parts = { messages: usedTokens - base, systemPrompt: base, skills: 0, memory: 0, tools: 0 };
  } else if (hasActual) {
    usedTokens = (promptActual || 0) + (evalActual || 0);
    source = 'actual';
    parts = scaleBreakdown(rawCounts, usedTokens);
  } else {
    usedTokens = rawCounts.messages + rawCounts.systemPrompt + rawCounts.skills + rawCounts.memory + rawCounts.tools;
    source = 'estimated';
    parts = rawCounts;
  }

  const freeTokens = Math.max(0, resolvedMax - usedTokens);
  const percent = resolvedMax > 0 ? Math.min(100, Math.round((usedTokens / resolvedMax) * 1000) / 10) : 0;

  return {
    model: String(model || ''),
    provider: String(provider || ''),
    maxTokens: resolvedMax,
    usedTokens,
    freeTokens,
    percent,
    source,
    ...(cloud && { split: 'cloud' }),
    breakdown: {
      messages: parts.messages,
      systemPrompt: parts.systemPrompt,
      skills: parts.skills,
      memory: parts.memory,
      tools: parts.tools,
      free: freeTokens,
    },
  };
}

module.exports = {
  LOCAL_CONTEXT_DEFAULTS,
  CONTEXT_LIMITS,
  estimateTokens,
  resolveContextLimit,
  getContextLimits,
  buildContextStats,
};
