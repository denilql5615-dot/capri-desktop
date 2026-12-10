'use strict';

// Turbo sidecar for Inkling 2 Mini GSQ-RCO Uncensored (IQ2_S) on RTX 4060 8GB:
// keeps all 12 triple-looped middle layers (blk.6..17), 100% attention, routers, and KV cache on CUDA0,
// offloading only 9 single-pass (non-loop) MoE expert blocks (blk.0..4, 20..23) to DDR5 RAM.
// Result: ~36 tok/s @ 64K (q4_0 KV) or ~36 tok/s @ 32K (q8_0 KV), ~3.5s cold load, ~14 GiB RAM free.

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const DEFAULT_PORT = 8769;
const DEFAULT_IDLE_MS = 10 * 60 * 1000;
const START_TIMEOUT_MS = 45_000;

const OLLAMA_LIB_DIR = path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Ollama', 'lib', 'ollama');
const LLAMA_SERVER_BIN = path.join(OLLAMA_LIB_DIR, 'llama-server.exe');
const CUDA_BACKEND_DIR = path.join(OLLAMA_LIB_DIR, 'cuda_v13');
const DEFAULT_MODEL_FILE = 'D:\\Capri\\models\\test\\inkling_gsq\\Inkling-2-Mini-Unbound-Uncensored-v3.1-GSQ-RCO-IQ2_S.gguf';

const NON_LOOP_OFF10_OT = 'blk\\.(0|1|2|3|4|19|20|21|22|23)\\.ffn_.*_exps\\.=CPU';
const NON_LOOP_OFF11_OT = 'blk\\.(0|1|2|3|4|5|19|20|21|22|23)\\.ffn_.*_exps\\.=CPU';

const PROFILES = Object.freeze({
  '32k_q8': { id: '32k_q8', ctx: 32768, kv: 'q8_0', ot: NON_LOOP_OFF10_OT },
  '64k_q4': { id: '64k_q4', ctx: 65536, kv: 'q4_0', ot: NON_LOOP_OFF11_OT },
});

const TARGET_MODEL_RE = /^capri-inkling-gsq-uncensored(?::(?:noproj|turbo))?$/i;

let child = null;
let ready = null;
let idleTimer = null;
let stopping = false;
let activeProfileId = null;
let last = { ok: false, port: DEFAULT_PORT, profile: null, error: null, loadMs: 0 };

function resolveProfile(override) {
  const key = String(override || process.env.CAPRI_INKLING_PROFILE || '64k_q4').trim().toLowerCase();
  return PROFILES[key] || PROFILES['64k_q4'];
}

function normalizeReasoningEffort(think) {
  if (think === false || think === 0) return 'none';
  if (think === true) return 'high';
  if (think === undefined || think === null || think === '') return 'low';
  if (typeof think === 'number' && Number.isFinite(think)) {
    if (think <= 0) return 'none';
    if (think <= 0.15) return 'minimal';
    if (think <= 0.45) return 'low';
    if (think <= 0.8) return 'medium';
    if (think <= 0.94) return 'high';
    return 'xhigh';
  }
  const s = String(think).trim().toLowerCase();
  if (['false', 'off', 'none', '0', 'no'].includes(s)) return 'none';
  if (['minimal', 'min', '0.1'].includes(s)) return 'minimal';
  if (['low', '0.2'].includes(s)) return 'low';
  if (['medium', 'med', '0.7'].includes(s)) return 'medium';
  if (['high', 'true', 'on', '0.9'].includes(s)) return 'high';
  if (['xhigh', 'max', '0.99'].includes(s)) return 'xhigh';
  return 'low';
}

function modelFile() {
  return process.env.CAPRI_INKLING_TURBO_GGUF || DEFAULT_MODEL_FILE;
}

function isTargetModel(model) {
  if (process.env.CAPRI_INKLING_TURBO === '0') return false;
  return TARGET_MODEL_RE.test(String(model || '').trim());
}

function available() {
  if (process.env.CAPRI_INKLING_TURBO === '0') return false;
  if (process.env.NODE_TEST_CONTEXT && process.env.CAPRI_INKLING_TURBO !== '1') return false;
  return fs.existsSync(LLAMA_SERVER_BIN) && fs.existsSync(CUDA_BACKEND_DIR) && fs.existsSync(modelFile());
}

function isRunning() {
  return Boolean(child && child.exitCode === null);
}

/** Sampling for another model through this sidecar, JSON in CAPRI_INKLING_TURBO_SAMPLING (Nanbeige: its own
 *  temperature, top-p, top-k and a presence penalty against thinking loops); it overrides Inkling's numbers. */
function sidecarSampling() {
  try {
    const v = JSON.parse(process.env.CAPRI_INKLING_TURBO_SAMPLING || '{}');
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch { return {}; }
}

function baseUrl() {
  const port = Number(process.env.CAPRI_INKLING_TURBO_PORT) || DEFAULT_PORT;
  return `http://127.0.0.1:${port}`;
}

function touchIdle() {
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => stop('idle'), DEFAULT_IDLE_MS);
  idleTimer.unref?.();
}

async function healthy() {
  try {
    const res = await fetch(`${baseUrl()}/health`, { signal: AbortSignal.timeout(1500) });
    return res.ok;
  } catch {
    return false;
  }
}

function stop(reason = 'manual') {
  clearTimeout(idleTimer);
  idleTimer = null;
  stopping = true;
  const proc = child;
  child = null;
  ready = null;
  activeProfileId = null;
  if (proc) {
    try { proc.kill(); } catch {}
    last = { ...last, ok: false, sleeping: reason };
  }
}

async function sleep(reason = 'handoff', waitMs = 900) {
  if (!child && !ready) return false;
  stop(reason);
  if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
  return true;
}

async function ensure({ profile: profileOverride, onBeforeStart } = {}) {
  const prof = resolveProfile(profileOverride);
  if (isRunning() && activeProfileId === prof.id && await healthy()) {
    touchIdle();
    return { ok: true, profile: prof, loadMs: 0 };
  }
  if (isRunning() && activeProfileId !== prof.id) {
    await sleep('profile-switch', 800);
  }
  if (ready) {
    const ok = await ready;
    return { ok, profile: prof, loadMs: last.loadMs || 0 };
  }
  if (!available()) {
    last = { ok: false, port: DEFAULT_PORT, profile: prof.id, error: 'turbo binary or GGUF missing', loadMs: 0 };
    return { ok: false, profile: prof, loadMs: 0 };
  }

  if (typeof onBeforeStart === 'function') {
    await onBeforeStart().catch(() => {});
  }

  stopping = false;
  const port = Number(process.env.CAPRI_INKLING_TURBO_PORT) || DEFAULT_PORT;
  const args = [
    '--model', modelFile(),
    '--port', String(port),
    '--host', '127.0.0.1',
    '--no-webui',
    '--offline',
    '--jinja',
    '--device', 'CUDA0',
    '-ngl', '999',
    '-fit', 'off',
    '-c', String(prof.ctx),
    '-np', '1',
    '--flash-attn', 'on',
    '--cache-type-k', prof.kv,
    '--cache-type-v', prof.kv,
    '-b', '512',
    '-ub', '512',
    '-t', '8',
    // a dense model run through this sidecar (the bench: Nanbeige, MedGemma) has no experts to offload
    ...(process.env.CAPRI_INKLING_TURBO_OT === 'none' ? [] : ['-ot', prof.ot]),
    '-lm', 'none', // avoid keeping a duplicate ~5.4 GB memory-mapped copy of CUDA0 weights in CPU RAM
    // extra flags for another model through this sidecar (the bench, 2026-12-10: Nanbeige's DFlash2 draft, its
    // window and KV type, its sampling defaults); later flags win in llama-server, so these override the profile
    ...String(process.env.CAPRI_INKLING_TURBO_ARGS || '').split(/\s+/).filter(Boolean),
  ];

  const t0 = Date.now();
  const proc = spawn(LLAMA_SERVER_BIN, args, {
    cwd: CUDA_BACKEND_DIR,
    env: { ...process.env, PATH: `${CUDA_BACKEND_DIR};${OLLAMA_LIB_DIR};${process.env.PATH || ''}` },
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child = proc;
  activeProfileId = prof.id;
  let errTail = '';
  proc.stderr.on('data', (d) => { errTail = (errTail + d.toString()).slice(-1200); });
  proc.stdout.on('data', (d) => { errTail = (errTail + d.toString()).slice(-1200); });

  ready = new Promise((resolve) => {
    const poll = async () => {
      if (child !== proc) return resolve(false);
      if (await healthy()) {
        const loadMs = Date.now() - t0;
        last = { ok: true, port, profile: prof.id, ctx: prof.ctx, kv: prof.kv, loadMs, error: null };
        touchIdle();
        if (process.argv.includes('--dev')) {
          console.log(`[inkling-turbo] ready profile=${prof.id} ctx=${prof.ctx} kv=${prof.kv} load=${loadMs}ms`);
        }
        return resolve(true);
      }
      if (Date.now() - t0 > START_TIMEOUT_MS) {
        last = { ok: false, port, profile: prof.id, error: 'inkling-turbo startup timeout', loadMs: Date.now() - t0 };
        stop('timeout');
        return resolve(false);
      }
      setTimeout(poll, 300);
    };
    poll();
    proc.on('exit', (code) => {
      if (child === proc) {
        child = null;
        ready = null;
        activeProfileId = null;
      }
      if (stopping) return resolve(false);
      last = { ok: false, port, profile: prof.id, error: `exited (${code}) ${errTail.replace(/\s+/g, ' ').slice(-240)}`.trim(), loadMs: 0 };
      console.warn('[inkling-turbo]', last.error);
      resolve(false);
    });
  });

  const ok = await ready;
  return { ok, profile: prof, loadMs: last.loadMs || 0 };
}

function toOpenAiMessages(messages) {
  let callSeq = 0;
  const recentIds = [];
  return (Array.isArray(messages) ? messages : []).map((m) => {
    if (!m || typeof m !== 'object') return m;
    if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length) {
      const converted = m.tool_calls.map((tc) => {
        const id = tc.id || `call_${++callSeq}`;
        recentIds.push(id);
        const fn = tc.function || {};
        const argsStr = typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments || {});
        return { id, type: 'function', function: { name: fn.name || '', arguments: argsStr } };
      });
      return { role: 'assistant', content: m.content || '', tool_calls: converted };
    }
    if (m.role === 'tool') {
      const id = m.tool_call_id || recentIds.shift() || `call_${++callSeq}`;
      return { role: 'tool', tool_call_id: id, content: String(m.content || '') };
    }
    const { images: _drop, ...rest } = m;
    return { role: rest.role, content: String(rest.content ?? '') };
  });
}

function parseArgsSafe(raw) {
  if (raw && typeof raw === 'object') return raw;
  const s = String(raw || '').trim();
  if (!s) return {};
  try { return JSON.parse(s); } catch { return { _raw: s }; }
}

async function chatTurn({
  model,
  messages,
  tools = null,
  numPredict = 2048,
  think = 'medium',
  onUsage = null,
  onThinking = null,
  onBeforeStart = null,
  profile = null,
}, onDelta = () => {}, signal) {
  const startInfo = await ensure({ profile, onBeforeStart });
  if (!startInfo.ok) {
    throw new Error(`inkling-turbo unavailable: ${last.error || 'failed to start'}`);
  }
  const prof = startInfo.profile;
  const effortKey = normalizeReasoningEffort(think);
  const effectiveMaxTokens = numPredict > 0 ? Math.max(numPredict, 2048) : 3072;
  const body = {
    model: model || 'capri-inkling-gsq-uncensored:noproj',
    messages: toOpenAiMessages(messages),
    stream: true,
    stream_options: { include_usage: true },
    max_tokens: effectiveMaxTokens,
    temperature: Array.isArray(tools) && tools.length ? 0.35 : 0.75,
    reasoning_effort: effortKey,
    chat_template_kwargs: { reasoning_effort: effortKey },
    ...(Array.isArray(tools) && tools.length ? { tools } : {}),
    ...sidecarSampling(),
  };

  const res = await fetch(`${baseUrl()}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`inkling-turbo ${res.status}: ${errText.slice(0, 240)}`);
  }

  touchIdle();
  const decoder = new TextDecoder();
  let buffer = '';
  let text = '';
  let thinking = '';
  let finishReason = '';
  let rawUsage = null;
  let timings = null;
  const tcByIdx = new Map();

  const consumeChunk = (obj) => {
    if (obj.error) throw new Error(obj.error.message || String(obj.error));
    if (obj.usage) rawUsage = obj.usage;
    if (obj.timings) timings = obj.timings;
    const choice = obj.choices?.[0];
    if (!choice) return;
    if (choice.finish_reason) finishReason = choice.finish_reason;
    const delta = choice.delta || {};
    if (delta.reasoning_content) {
      thinking += delta.reasoning_content;
      try { onThinking?.(delta.reasoning_content); } catch {}
    }
    if (delta.content) {
      text += delta.content;
      onDelta(delta.content);
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        const idx = Number.isInteger(tc.index) ? tc.index : 0;
        const cur = tcByIdx.get(idx) || { id: tc.id || '', name: '', arguments: '' };
        if (tc.id) cur.id = tc.id;
        if (tc.function?.name) cur.name += tc.function.name;
        if (tc.function?.arguments) cur.arguments += tc.function.arguments;
        tcByIdx.set(idx, cur);
      }
    }
  };

  for await (const chunk of res.body) {
    buffer += decoder.decode(chunk, { stream: true });
    let nl;
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;
      try { consumeChunk(JSON.parse(payload)); } catch {}
    }
  }
  signal?.throwIfAborted();
  touchIdle();

  const toolCalls = [...tcByIdx.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, tc]) => ({
      id: tc.id || undefined,
      function: {
        name: tc.name.trim(),
        arguments: parseArgsSafe(tc.arguments),
      },
    }))
    .filter((tc) => tc.function.name);

  const promptTokens = rawUsage?.prompt_tokens ?? timings?.prompt_n ?? null;
  const evalTokens = rawUsage?.completion_tokens ?? timings?.predicted_n ?? null;
  const evalDurationNs = Number.isFinite(timings?.predicted_ms) && timings.predicted_ms > 0
    ? Math.round(timings.predicted_ms * 1e6)
    : null;
  const promptEvalDurationNs = Number.isFinite(timings?.prompt_ms) && timings.prompt_ms > 0
    ? Math.round(timings.prompt_ms * 1e6)
    : null;

  const usage = {
    model: model || 'capri-inkling-gsq-uncensored:noproj',
    promptTokens,
    evalTokens,
    numCtx: prof.ctx,
    ...(startInfo.loadMs > 0 && { loadDurationNs: startInfo.loadMs * 1e6 }),
    ...(promptEvalDurationNs != null && { promptEvalDurationNs }),
    ...(evalDurationNs != null && { evalDurationNs }),
    ...(finishReason && { doneReason: finishReason }),
    ...(thinking.length > 0 && { thinkingChars: thinking.length }),
    turboProfile: prof.id,
    reasoningEffort: effortKey,
  };
  try { onUsage?.(usage); } catch {}

  return { text, thinking, toolCalls, usage };
}

async function jsonChat({
  model,
  messages,
  schema = null,
  temperature = 0.2,
  numPredict = 400,
  onBeforeStart = null,
  profile = null,
}, signal) {
  const startInfo = await ensure({ profile, onBeforeStart });
  if (!startInfo.ok) throw new Error(`inkling-turbo unavailable: ${last.error || 'failed to start'}`);
  const body = {
    model: model || 'capri-inkling-gsq-uncensored:noproj',
    messages: toOpenAiMessages(messages),
    stream: false,
    max_tokens: Math.max(Number(numPredict) || 400, 512),
    temperature,
    reasoning_effort: 'none',
    chat_template_kwargs: { reasoning_effort: 'none' },
    ...(schema ? { response_format: { type: 'json_schema', json_schema: { name: 'capri_json', schema } } } : {}),
  };
  const res = await fetch(`${baseUrl()}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok) throw new Error(`inkling-turbo ${res.status}: ${(await res.text().catch(() => '')).slice(0, 200)}`);
  touchIdle();
  const json = await res.json();
  if (json.error) throw new Error(json.error.message || String(json.error));
  return String(json.choices?.[0]?.message?.content || '');
}

function extractTextLogprobs(rawList = []) {
  if (!Array.isArray(rawList) || !rawList.length) return [];
  let startIdx = 0;
  for (let i = 0; i < rawList.length; i++) {
    const tok = String(rawList[i]?.token || '');
    if (tok === '<|content_text|>') startIdx = i + 1;
  }
  const out = [];
  for (let i = startIdx; i < rawList.length; i++) {
    const item = rawList[i];
    const tok = String(item?.token || '');
    if (tok === '<|end_message|>' || tok === '<|end_turn|>' || tok === '<|message_model|>') break;
    out.push({
      token: tok,
      logprob: item.logprob,
      top_logprobs: Array.isArray(item.top_logprobs) ? item.top_logprobs : [],
    });
  }
  return out;
}

async function pick({
  model,
  messages,
  numPredict = 8,
  topLogprobs = 10,
  onBeforeStart = null,
  profile = null,
}, signal) {
  const startInfo = await ensure({ profile, onBeforeStart });
  if (!startInfo.ok) throw new Error(`inkling-turbo unavailable: ${last.error || 'failed to start'}`);
  const body = {
    model: model || 'capri-inkling-gsq-uncensored:noproj',
    messages: toOpenAiMessages(messages),
    stream: false,
    max_tokens: Math.max(Number(numPredict) || 8, 256),
    temperature: 0,
    logprobs: true,
    top_logprobs: topLogprobs,
    reasoning_effort: 'none',
    chat_template_kwargs: { reasoning_effort: 'none' },
  };
  const res = await fetch(`${baseUrl()}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok) throw new Error(`inkling-turbo ${res.status}: ${(await res.text().catch(() => '')).slice(0, 200)}`);
  touchIdle();
  const json = await res.json();
  if (json.error) throw new Error(json.error.message || String(json.error));
  const choice = json.choices?.[0] || {};
  return {
    content: String(choice.message?.content || ''),
    logprobs: extractTextLogprobs(choice.logprobs?.content || []),
  };
}

function status() {
  return { ...last, running: isRunning(), available: available(), profile: activeProfileId || resolveProfile().id };
}

module.exports = {
  PROFILES,
  isTargetModel,
  available,
  isRunning,
  resolveProfile,
  normalizeReasoningEffort,
  ensure,
  stop,
  sleep,
  chatTurn,
  jsonChat,
  pick,
  extractTextLogprobs,
  status,
};
