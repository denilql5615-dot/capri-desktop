'use strict';

const { execFile } = require('node:child_process');
const { isAuxiliaryModel } = require('./phone-model');
const { findEntryByModelName, resolveThinkValue } = require('./local-catalog');
const { MODEL: MEMORY_EMBEDDING_MODEL } = require('./memory-embeddings');
const inklingTurbo = require('./inkling-turbo');
const polystrata = require('./polystrata');

// The RTX holds one heavy engine at a time. Before PolyStrata (fast Qwen 4) starts: Inkling Turbo and every
// GPU-backed Ollama model goes to sleep. A CPU-only memory index doesn't compete for the card.
// Before anything else runs on the GPU, PolyStrata goes to sleep and its process is waited out.
async function freeGpuForPolystrata() {
  await inklingTurbo.sleep('polystrata').catch(() => {});
  const names = (await loadedModels(undefined, { keepCpuMemoryIndex: true })) || [];
  await Promise.all(names.map(unload));
}
async function sleepPolystrata(reason) {
  if (polystrata.isRunning()) await polystrata.sleep(reason).catch(() => {});
}
// Inkling on PolyStrata (config inklingEngine: 'polystrata', and our engine with token probabilities built)
const inklingPoly = (model) => polystrata.inklingOnPoly(model);

// Talking to her: a local model through Ollama (https://ollama.com). Done from here, not from
// the overlay's page, which can't reach other local ports. Everything stays on this machine
// unless OLLAMA_HOST points somewhere else, or you pick one of Ollama's cloud models ("beam:cloud"):
// those run on its servers, with the account you're signed in with in Ollama.

function base() {
  let host = process.env.OLLAMA_HOST || '127.0.0.1:11434';
  if (!/^https?:\/\//.test(host)) host = `http://${host}`;
  return host.replace('://0.0.0.0', '://127.0.0.1').replace(/\/+$/, '');
}

// Ollama's errors come as {"error": "..."}. A cloud model can also say you're signed out (401) or
// out of free use for now (429): her chat moves on to another model then (main.js).
async function failure(res) {
  const body = await res.text().catch(() => '');
  let message = body || `Ollama answered ${res.status}`;
  try {
    message = JSON.parse(body).error || message;
  } catch {
    // not JSON: the body says it
  }
  const code = res.status === 429 || res.status === 503 ? 'busy'
    : res.status === 401 ? 'signin'
      : [402, 403, 404].includes(res.status) ? 'gone' : null;
  return Object.assign(new Error(message), { status: res.status, code });
}

// What Ollama said about each model it lists: { cloud, thinking }
const known = new Map();

// Models kept in memory for good (her fast brain, brains.js): every request for them says so, or the
// usual 5 minutes of one request would let Ollama drop it.
const pinned = new Set();
const pin = (model) => model && pinned.add(model);
const keepFor = (model, usual) => (pinned.has(model) || isAuxiliaryModel(model) ? -1 : usual);

// Per-model context window rule (FAST/MAIN/Qwen3.6 = 32768, Qwen4 = 16384, Inkling = 10240): applied uniformly
// across chat, jsonChat, pick, and warm so Ollama never reloads the model in VRAM due to mismatched num_ctx.
const AUX_DEFAULT_CTX = 16384;
const QWEN36_DEFAULT_CTX = 32768;
const QWEN4_DEFAULT_CTX = 16384;
const INKLING_DEFAULT_CTX = 65536;
const isQwen36Model = (model) => /(?:^|\/)capri-qwen36-heretic(?::|$)|(?:^|\/)qwen3\.6[^:/]*heretic/i.test(model || '');
const isQwen4Model = (model) => /(?:^|\/)(?:capri-)?qwen4(?:[-:]|$)/i.test(model || '');
const isInklingModel = (model) => /inkling/i.test(model || '');
const contexts = new Map();
let lastUsage = null;
function setContextFor(model, numCtx) {
  if (!model) return;
  const n = Number(numCtx);
  if (Number.isFinite(n) && n > 0) contexts.set(model, Math.trunc(n));
  else contexts.delete(model);
}
function ctxFor(model, explicitCtx = null) {
  if (model && contexts.has(model)) return contexts.get(model);
  const n = Number(explicitCtx);
  if (Number.isFinite(n) && n > 0) return Math.trunc(n);
  if (isQwen36Model(model)) return QWEN36_DEFAULT_CTX;
  if (isInklingModel(model)) return INKLING_DEFAULT_CTX;
  if (isQwen4Model(model)) return QWEN4_DEFAULT_CTX;
  return isAuxiliaryModel(model) ? AUX_DEFAULT_CTX : null;
}
function getLastUsage() {
  return lastUsage ? { ...lastUsage } : null;
}

// The models installed, by name ("llama3.2:latest", "beam:cloud"...).
async function models() {
  const res = await fetch(`${base()}/api/tags`, { signal: AbortSignal.timeout(2500) });
  if (!res.ok) throw await failure(res);
  const { models: list = [] } = await res.json();
  for (const m of list) known.set(m.name, { cloud: Boolean(m.remote_host), thinking: Boolean(m.capabilities?.includes('thinking')) });
  const names = list.map((m) => m.name);
  for (const extra of polystrata.installedNames()) if (!names.includes(extra)) names.push(extra);
  return names;
}

// Run on Ollama's servers rather than this PC
const isCloud = (model) => known.get(model)?.cloud ?? /[:-]cloud$/.test(model || '');
// Gemma 4 / Qwen 3 by name too: a GGUF from Hugging Face ("hf.co/…/gemma-4-…-heretic") isn't marked
// "thinking" by Ollama, yet thinks by default and spends the whole answer on it unless told not to.
const THINKS_RE = /(^|\/)(gemma-?4|capri-gemma26b|capri-e4b|qwen3|(?:capri-)?qwen4)/i;
const canThink = (model) => Boolean(known.get(model)?.thinking) || THINKS_RE.test(model || '') || isAuxiliaryModel(model);

function withSystemPrefix(messages, prefix) {
  const list = Array.isArray(messages) ? messages.map((m) => ({ ...m })) : [];
  if (!prefix) return list;
  const sysIdx = list.findIndex((m) => m?.role === 'system');
  if (sysIdx >= 0) {
    const cur = String(list[sysIdx].content || '');
    if (!cur.includes(prefix)) list[sysIdx].content = cur ? `${prefix}\n${cur}` : prefix;
  } else {
    list.unshift({ role: 'system', content: prefix });
  }
  return list;
}

function buildThinkingDispatch(model, messages, thinkParam) {
  const thinking = canThink(model);
  const cloud = isCloud(model);
  if (cloud) {
    const active = thinking && thinkParam !== false && thinkParam !== 'false';
    return {
      messages,
      apiThink: active ? (typeof thinkParam === 'string' ? thinkParam : 'low') : (thinking ? false : undefined),
      thinkingActive: active,
    };
  }
  if (thinkParam === undefined) {
    return {
      messages,
      apiThink: thinking ? false : undefined,
      thinkingActive: false,
    };
  }
  const spec = resolveThinkValue(model, thinkParam);
  if (spec) {
    if (spec.trigger === 'gemma-token') {
      return {
        messages: spec.enabled ? withSystemPrefix(messages, '<|think|>') : messages,
        apiThink: spec.enabled ? undefined : false,
        thinkingActive: spec.enabled,
      };
    }
    if (spec.trigger === 'inkling-effort') {
      const tag = `Thinking effort level: ${spec.value === 0 ? '0' : spec.value}`;
      return {
        messages: withSystemPrefix(messages, tag),
        apiThink: undefined,
        thinkingActive: spec.enabled,
        effortId: spec.effortId,
      };
    }
    return {
      messages,
      apiThink: spec.value,
      thinkingActive: spec.enabled,
      effortId: spec.effortId,
    };
  }
  const explicitBool = thinkParam === true || thinkParam === 'true' || thinkParam === 'on' || (typeof thinkParam === 'string' && !['false', 'off', 'none', '0'].includes(thinkParam));
  return {
    messages,
    apiThink: thinking ? (explicitBool ? (typeof thinkParam === 'string' && thinkParam !== 'true' && thinkParam !== 'on' ? thinkParam : true) : false) : undefined,
    thinkingActive: Boolean(thinking && explicitBool),
  };
}

// Your Ollama account, when you're signed in to it on this PC: { name, plan }. Signed out: { signin },
// the page that links this PC to an account. null when Ollama can't tell (asleep, cloud turned off).
async function account() {
  const res = await fetch(`${base()}/api/me`, { method: 'POST', signal: AbortSignal.timeout(6000) }).catch(() => null);
  if (!res) return null;
  const body = await res.json().catch(() => ({}));
  if (res.ok && body.name) return { name: body.name, plan: body.plan || '' };
  const url = String(body.signin_url || '');
  return url.startsWith('https://ollama.com/') ? { signin: url } : null;
}

// The cloud models you can use for free ("beam:cloud"). There's no API for prices: this reads the
// "free" badges on Ollama's list of cloud models, a few times a day at most.
let free = { at: 0, names: [] };
async function freeModels() {
  if (Date.now() - free.at < 6 * 3600e3) return free.names;
  const res = await fetch('https://ollama.com/search?c=cloud', { signal: AbortSignal.timeout(8000) }).catch(() => null);
  const page = res?.ok ? await res.text().catch(() => '') : '';
  if (!page) return free.names;
  const names = [];
  for (const [card] of page.matchAll(/<li\b[\s\S]*?<\/li>/g)) {
    const slug = /href="\/library\/([\w.-]+)/.exec(card)?.[1];
    if (slug && />\s*free\s*</i.test(card)) names.push(`${slug}:cloud`);
  }
  free = { at: Date.now(), names: [...new Set(names)] };
  return free.names;
}

// Loads the model into memory ahead of the first message (the first answer after a fresh start
// otherwise waits for it to load, which can take a while). Nothing to load for a cloud model.
// A 26B one is never loaded ahead: it comes only when asked for (brains.js).
function warm(model, keepAlive = '5m', { explicit = false } = {}) {
  if (!model || isCloud(model) || (!explicit && (/26b/i.test(model) || isAuxiliaryModel(model)))) return;
  if (polystrata.isTargetModel(model)) {
    return polystrata.ensure({ model, onBeforeStart: freeGpuForPolystrata }).catch(() => {});
  }
  if (inklingPoly(model)) {
    return polystrata.ensure({ spec: 'inkling', model, onBeforeStart: freeGpuForPolystrata }).catch(() => {});
  }
  if (polystrata.isRunning()) return sleepPolystrata(`warm:${model}`).then(() => warm(model, keepAlive, { explicit }));
  if (inklingTurbo.isTargetModel(model) && inklingTurbo.available()) {
    return inklingTurbo.ensure({
      onBeforeStart: async () => {
        const names = (await loadedModels()) || [];
        await Promise.all(names.map(unload));
      },
    }).catch(() => {});
  }
  const numCtx = ctxFor(model);
  const entry = findEntryByModelName(model);
  return fetch(`${base()}/api/generate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model,
      keep_alive: keepFor(model, keepAlive),
      options: {
        ...(numCtx && { num_ctx: numCtx }),
        ...(entry?.useMmap && { use_mmap: true }),
      },
    }),
  }).then((res) => {
    if (res?.ok && (entry?.useMmap || isInklingModel(model))) {
      setTimeout(() => trimHeavyWorkingSet(), 1500).unref?.();
    }
    return res;
  }).catch(() => {});
}

let lastTrimAt = 0;
let trimInFlight = false;
function trimHeavyWorkingSet({ minBytes = 2 * 1024 * 1024 * 1024, force = false } = {}) {
  if (process.platform !== 'win32' || process.env.NODE_TEST_CONTEXT || process.env.CAPRI_DISABLE_TRIM === '1') {
    return Promise.resolve(false);
  }
  const now = Date.now();
  if (trimInFlight || (!force && now - lastTrimAt < 15000)) return Promise.resolve(false);
  trimInFlight = true;
  lastTrimAt = now;
  const ps = [
    "$sig='[DllImport(\"psapi.dll\")] public static extern bool EmptyWorkingSet(IntPtr hProcess);';",
    "$t=Add-Type -MemberDefinition $sig -Name CapriMemTrim -Namespace Win32 -PassThru;",
    `Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -match '^(llama-server|ollama)' -and $_.WorkingSet64 -gt ${Math.trunc(minBytes)} } | ForEach-Object { [void]$t::EmptyWorkingSet($_.Handle) }`,
  ].join(' ');
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', ps], { windowsHide: true, timeout: 8000 }, (err) => {
      trimInFlight = false;
      resolve(!err);
    });
  });
}

// Free its VRAM before loading another large local model.
async function unload(model) {
  if (!model || isCloud(model)) return true;
  if (polystrata.isTargetModel(model)) return polystrata.sleep('unload').then(() => true).catch(() => false);
  if (inklingPoly(model) && polystrata.runningSpec() === 'inkling') await polystrata.sleep('unload').catch(() => {});
  if (inklingTurbo.isTargetModel(model)) {
    await inklingTurbo.sleep('unload').catch(() => {});
  }
  const res = await fetch(`${base()}/api/generate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model, keep_alive: 0 }),
  }).catch(() => null);
  return Boolean(res?.ok);
}

// Non-cloud models currently loaded in Ollama (/api/ps), or null if Ollama didn't answer.
async function loadedModels(signal, { keepCpuMemoryIndex = false } = {}) {
  const res = await fetch(`${base()}/api/ps`, signal ? { signal } : undefined).catch(() => null);
  if (!res?.ok) return null;
  const { models = [] } = await res.json().catch(() => ({}));
  return models.filter((m) => !keepCpuMemoryIndex || m.size_vram !== 0 ||
    (m.name || m.model) !== MEMORY_EMBEDDING_MODEL).map((m) => m.name || m.model)
    .filter((name) => name && !isCloud(name));
}

// Every model Ollama has in memory out of it (her chat model, a roleplay one, a vision one): the GPU free
// for something else (comfy.js). They load again by themselves on the next message.
async function unloadAll() {
  await inklingTurbo.sleep('unload-all').catch(() => {});
  await sleepPolystrata('unload-all');
  const names = (await loadedModels()) || [];
  await Promise.all(names.map(unload));
  return names;
}

const RUNNER_CRASH_RE = /llama-server process has terminated|CUDA error|shared object initialization failed|0xc0000409|\bLoad failed\b/i;

function waitWithSignal(ms, signal) {
  if (!ms || ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason || Object.assign(new Error('Aborted'), { name: 'AbortError' }));
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason || Object.assign(new Error('Aborted'), { name: 'AbortError' }));
    };
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}

async function withRunnerRetry(model, signal, work, { maxRetries = 2, retryDelayMs = 1200, canRetry = () => true } = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await work();
    } catch (err) {
      if (signal?.aborted || attempt >= maxRetries || !canRetry() || !RUNNER_CRASH_RE.test(err?.message || '')) {
        throw err;
      }
      await unload(model).catch(() => {});
      await waitWithSignal(retryDelayMs, signal);
    }
  }
}

// One turn against `/api/chat`, streamed: supports optional native `tools` JSON Schemas and returns `{ text, thinking, toolCalls, usage }`.
async function chatTurn({ model, messages, tools = null, numPredict = 240, keepAlive = '5m', numCtx = null, think, onUsage = null, onThinking = null, retryDelayMs = 1200 }, onDelta = () => {}, signal) {
  const dispatch = buildThinkingDispatch(model, messages, think);
  const catalogEntry = findEntryByModelName(model);
  const effectiveCtx = ctxFor(model, numCtx);
  const effectivePredict = dispatch.thinkingActive
    ? (numPredict > 0 && numPredict < 4096 ? 4096 : (isCloud(model) && numPredict === 240 ? 1200 : numPredict))
    : numPredict;
  if (polystrata.isTargetModel(model)) {
    return polystrata.chatTurn({
      model,
      messages,
      tools,
      numPredict: effectivePredict,
      think: dispatch.effortId !== undefined ? dispatch.effortId : think,
      onUsage: (u) => { lastUsage = u; try { onUsage?.(u); } catch {} },
      onThinking,
      onBeforeStart: freeGpuForPolystrata,
    }, onDelta, signal);
  }
  if (inklingPoly(model)) {
    return polystrata.chatTurn({
      spec: 'inkling',
      model,
      messages,
      tools,
      numPredict: effectivePredict,
      think: dispatch.effortId !== undefined ? dispatch.effortId : think,
      onUsage: (u) => { lastUsage = u; try { onUsage?.(u); } catch {} },
      onThinking,
      onBeforeStart: freeGpuForPolystrata,
    }, onDelta, signal);
  }
  if (!isCloud(model)) await sleepPolystrata(`chat:${model}`);
  if (inklingTurbo.isTargetModel(model) && inklingTurbo.available()) {
    const turboThink = dispatch.effortId !== undefined ? dispatch.effortId : think;
    const res = await inklingTurbo.chatTurn({
      model,
      messages,
      tools,
      numPredict: effectivePredict,
      think: turboThink,
      onUsage: (u) => { lastUsage = u; try { onUsage?.(u); } catch {} },
      onThinking,
      onBeforeStart: async () => {
        const names = (await loadedModels()) || [];
        await Promise.all(names.map(unload));
      },
    }, onDelta, signal);
    return res;
  }
  if (!isCloud(model) && inklingTurbo.isRunning()) {
    await inklingTurbo.sleep(`ollama-model:${model}`).catch(() => {});
  }
  let emittedBeforeCrash = false;
  return withRunnerRetry(model, signal, async () => {
    emittedBeforeCrash = false;
    const res = await fetch(`${base()}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model,
        messages: dispatch.messages,
        stream: true,
        keep_alive: keepFor(model, keepAlive),
        ...(Array.isArray(tools) && tools.length && { tools }),
        ...(dispatch.apiThink !== undefined && { think: dispatch.apiThink }),
        options: {
          temperature: Array.isArray(tools) && tools.length ? 0.35 : 0.85,
          num_predict: effectivePredict,
          ...(effectiveCtx && { num_ctx: effectiveCtx }),
          ...(catalogEntry?.useMmap && { use_mmap: true }),
        },
      }),
      signal,
    });
    if (!res.ok) throw await failure(res);
    const decoder = new TextDecoder();
    let buffer = '';
    let text = '';
    let thinkingText = '';
    let thinkingChars = 0;
    let usage = null;
    const toolCalls = [];
    const consume = (msg) => {
      if (msg.error) throw new Error(msg.error);
      const thinkPiece = String(msg.message?.thinking || '');
      if (thinkPiece) {
        emittedBeforeCrash = true;
        thinkingChars += thinkPiece.length;
        thinkingText += thinkPiece;
        try { onThinking?.(thinkPiece); } catch {}
      }
      if (Array.isArray(msg.message?.tool_calls) && msg.message.tool_calls.length) {
        for (const tc of msg.message.tool_calls) {
          if (tc && tc.function) toolCalls.push(tc);
        }
      }
      const piece = msg.message?.content || '';
      if (piece) {
        emittedBeforeCrash = true;
        text += piece;
        onDelta(piece);
      }
      if (!msg.done) return false;
      const hasPrompt = Number.isFinite(msg.prompt_eval_count) && msg.prompt_eval_count >= 0;
      const hasEval = Number.isFinite(msg.eval_count) && msg.eval_count >= 0;
      if (hasPrompt || hasEval) {
        usage = {
          model,
          promptTokens: hasPrompt ? Math.trunc(msg.prompt_eval_count) : null,
          evalTokens: hasEval ? Math.trunc(msg.eval_count) : null,
          numCtx: effectiveCtx,
          ...(Number.isFinite(msg.load_duration) && { loadDurationNs: msg.load_duration }),
          ...(Number.isFinite(msg.prompt_eval_duration) && { promptEvalDurationNs: msg.prompt_eval_duration }),
          ...(Number.isFinite(msg.eval_duration) && { evalDurationNs: msg.eval_duration }),
          ...(Number.isFinite(msg.total_duration) && { totalDurationNs: msg.total_duration }),
          ...(msg.done_reason && { doneReason: msg.done_reason }),
          ...(thinkingChars > 0 && { thinkingChars }),
        };
        lastUsage = usage;
        try { onUsage?.(usage); } catch {}
      }
      if (catalogEntry?.useMmap || isInklingModel(model)) {
        setTimeout(() => trimHeavyWorkingSet(), 800).unref?.();
      }
      if (!text.trim() && toolCalls.length === 0) {
        console.warn('[capri] empty Ollama answer', model, {
          thinkingChars, doneReason: msg.done_reason || '', evalCount: msg.eval_count || 0,
        });
      }
      return true;
    };
    for await (const chunk of res.body) {
      buffer += decoder.decode(chunk, { stream: true });
      let nl;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (line && consume(JSON.parse(line))) return { text, thinking: thinkingText, toolCalls, usage };
      }
    }
    signal?.throwIfAborted();
    const tail = (buffer + decoder.decode()).trim();
    if (tail) {
      let finalFrame;
      try { finalFrame = JSON.parse(tail); } catch { /* the socket may have closed inside a frame */ }
      if (finalFrame && consume(finalFrame)) return { text, thinking: thinkingText, toolCalls, usage };
    }
    throw Object.assign(new Error('Ollama прервал ответ до подтверждения завершения.'), { code: 'incomplete' });
  }, { retryDelayMs, canRetry: () => !emittedBeforeCrash });
}

// Her answer, streamed: onDelta(piece) as it comes, resolves with all of it (and notifies onThinking if provided).
async function chat(opts, onDelta = () => {}, signal) {
  const res = await chatTurn(opts, onDelta, signal);
  return res.text;
}

// One step of a task (agent.js): her answer as JSON held to `schema`. Not streamed, no thinking aloud
// (it would eat the turn); a long context, as the snapshots pile up.
async function jsonChat({ model, messages, schema, temperature = 0.2, numPredict = 400, think, numCtx = null, retryDelayMs = 1200 }, signal) {
  if (polystrata.isTargetModel(model)) {
    return polystrata.jsonChat({ model, messages, schema, temperature, numPredict, onBeforeStart: freeGpuForPolystrata }, signal);
  }
  if (inklingPoly(model)) {
    return polystrata.jsonChat({ spec: 'inkling', model, messages, schema, temperature, numPredict, onBeforeStart: freeGpuForPolystrata }, signal);
  }
  if (!isCloud(model)) await sleepPolystrata(`json:${model}`);
  if (inklingTurbo.isTargetModel(model) && inklingTurbo.available()) {
    return inklingTurbo.jsonChat({
      model, messages, schema, temperature, numPredict,
      onBeforeStart: async () => {
        const names = (await loadedModels()) || [];
        await Promise.all(names.map(unload));
      },
    }, signal);
  }
  const useThink = think !== undefined ? think : (canThink(model) ? false : undefined);
  const effectiveCtx = ctxFor(model, numCtx);
  return withRunnerRetry(model, signal, async () => {
    const res = await fetch(`${base()}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model, messages, format: schema, stream: false, keep_alive: keepFor(model, '15m'),
        ...(useThink !== undefined && { think: useThink }),
        options: { temperature, num_predict: numPredict, ...(effectiveCtx && { num_ctx: effectiveCtx }) },
      }),
      signal,
    });
    if (!res.ok) throw await failure(res);
    const json = await res.json();
    if (json.error) throw new Error(json.error);
    return json.message?.content || '';
  }, { retryDelayMs });
}

// A few tokens with how sure the model was of each (her router, router.js): { content, logprobs }.
// No thinking; her usual context, so she isn't loaded again between chat turns.
async function pick({ model, messages, numPredict = 8, topLogprobs = 10, numCtx = null, retryDelayMs = 1200 }, signal) {
  if (polystrata.isTargetModel(model)) throw new Error('PolyStrata пока не отдаёт вероятности токенов: pick только на Inkling Turbo или Ollama.');
  if (inklingPoly(model)) {
    return polystrata.pick({ spec: 'inkling', model, messages, numPredict, topLogprobs, onBeforeStart: freeGpuForPolystrata }, signal);
  }
  if (!isCloud(model)) await sleepPolystrata(`pick:${model}`);
  if (inklingTurbo.isTargetModel(model) && inklingTurbo.available()) {
    return inklingTurbo.pick({
      model, messages, numPredict, topLogprobs,
      onBeforeStart: async () => {
        const names = (await loadedModels()) || [];
        await Promise.all(names.map(unload));
      },
    }, signal);
  }
  const effectiveCtx = ctxFor(model, numCtx);
  return withRunnerRetry(model, signal, async () => {
    const res = await fetch(`${base()}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model, messages, stream: false, keep_alive: keepFor(model, '15m'), logprobs: true, top_logprobs: topLogprobs,
        ...(canThink(model) && { think: false }),
        options: { temperature: 0, num_predict: numPredict, ...(effectiveCtx && { num_ctx: effectiveCtx }) },
      }),
      signal,
    });
    if (!res.ok) throw await failure(res);
    const json = await res.json();
    if (json.error) throw new Error(json.error);
    return { content: json.message?.content || '', logprobs: json.logprobs || [] };
  }, { retryDelayMs });
}

// Whether a model can look at pictures (gemma3 can, llama3.2 can't). Can't tell: yes, try it.
async function canSee(model) {
  const res = await fetch(`${base()}/api/show`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model }),
    signal: AbortSignal.timeout(5000),
  }).catch(() => null);
  if (!res?.ok) return true;
  const info = await res.json().catch(() => ({}));
  return !Array.isArray(info.capabilities) || info.capabilities.includes('vision');
}

function spokenModelKey(name) {
  return String(name || '').toLowerCase()
    .replace(/кьюэн|кьюен|кьювен|квэн|квен|куэн|куен|квин|куин/g, 'qwen')
    .replace(/три\s+с\s+половиной/g, '3.5')
    .replace(/двенадцать/g, '12').replace(/восемь/g, '8').replace(/пять/g, '5').replace(/четыре/g, '4').replace(/три/g, '3')
    .replace(/точка/g, '.').replace(/ви\s*[- ]?эл|вл/g, 'vl').replace(/би/g, 'b').replace(/б/g, 'b')
    .replace(/фаун/g, 'faun').replace(/эм\s*эн/g, 'mn')
    .replace(/[^a-z0-9]/g, '');
}

const PRIMARY_MAIN_LIST = ['capri-qwen4-35b-a3b:noproj', 'qwen4:35b-a3b', 'capri-gemma26b-heretic:noproj', 'hf.co/llmfan46/gemma-4-26B-A4B-it-qat-q4_0-uncensored-heretic-GGUF:Q4_0'];
const PRIMARY_FAST_LIST = ['capri-inkling-gsq-uncensored:noproj', 'capri-inkling-gsq-uncensored:turbo', 'capri-e4b-stage9-v2:noproj', 'capri-e4b-stage9-v2:latest'];
const SPOKEN_MODELS = {
  основная: PRIMARY_MAIN_LIST,
  основную: PRIMARY_MAIN_LIST,
  большая: PRIMARY_MAIN_LIST,
  большую: PRIMARY_MAIN_LIST,
  воркер: PRIMARY_MAIN_LIST,
  быстрая: PRIMARY_FAST_LIST,
  быструю: PRIMARY_FAST_LIST,
  база: PRIMARY_FAST_LIST,
  базу: PRIMARY_FAST_LIST,
  инклинг: PRIMARY_FAST_LIST,
  зрение: PRIMARY_FAST_LIST,
  зрения: PRIMARY_FAST_LIST,
  зрительную: PRIMARY_FAST_LIST,
};

function findSpokenModel(list, wanted) {
  const key = spokenModelKey(wanted);
  const said = String(wanted || '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  const named = SPOKEN_MODELS[said] || SPOKEN_MODELS[key];
  if (Array.isArray(named)) {
    for (const candidate of named) {
      const hit = list.find((model) => model.toLowerCase() === candidate.toLowerCase());
      if (hit) return hit;
    }
  }
  return key ? list.find((model) => spokenModelKey(model) === key) || null : null;
}

// Her eyes when the roles (brains.js) aren't on: a model of the family that can look, or null.
function screenModel(list = []) {
  return [...PRIMARY_FAST_LIST, ...PRIMARY_MAIN_LIST, 'gemma4:26b-a4b-it-qat'].find((name) => list.includes(name)) || null;
}

const retryEmptyVision = (text, attempt) => attempt === 0 && !String(text || '').trim();
const visionPrompt = (text) => String(text || '');
const isSidecarModel = (model) => (inklingTurbo.isTargetModel(model) && inklingTurbo.available()) || polystrata.isTargetModel(model) || inklingPoly(model);

// Background warmups and router/judge requests can bypass Brains.withModel.
let activeRequests = 0;
let specialist = false;
function tracked(fn) {
  return async (...args) => {
    if (specialist) {
      if (fn === warm) return;
      throw new Error('Видеокарта занята моделью отдела.');
    }
    activeRequests++;
    try { return await fn(...args); } finally { activeRequests--; }
  };
}

async function withSpecialist(run) {
  if (specialist || activeRequests) throw new Error('Дождись завершения текущего запроса к модели.');
  specialist = true;
  try {
    await polystrata.sleep('specialist');
    await inklingTurbo.sleep('specialist');
    return await run();
  } finally {
    specialist = false;
  }
}

module.exports = { AUX_DEFAULT_CTX, QWEN36_DEFAULT_CTX, QWEN4_DEFAULT_CTX, INKLING_DEFAULT_CTX, base, models, loadedModels, isCloud, isSidecarModel, pin, setContextFor, ctxFor, getLastUsage, account, freeModels, warm: tracked(warm), unload, unloadAll, trimHeavyWorkingSet, chat: tracked(chat), chatTurn: tracked(chatTurn), jsonChat: tracked(jsonChat), pick: tracked(pick), withSpecialist, canSee, findSpokenModel, screenModel, retryEmptyVision, visionPrompt };
