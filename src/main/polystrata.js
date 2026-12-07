'use strict';

// PolyStrata sidecar for the fast heavy worker: Qwen 4 35B-A3B UD-IQ2_XS on RTX 4060 8 GB (experimental).
// Codex's bench 2026-12-08 (Obsidian GENESIS/PolyStrata — передача Claude и план интеграции): same 16K
// document 52 s here vs 177 s on Ollama Q4_K_M; ~74–77 tok/s. The Q4_K_M worker in Ollama stays the default
// and the fallback: this one is picked by hand ("Qwen 4 · быстрый"), 32K/64K only when asked for.
//
// The engine is PolyStrata's own OpenAI-compatible server (Python, terminal/serve/server.py) over
// strata-poly.exe, both from the official release in D:\Capri\tools\polystrata. It owns the RTX while it runs:
// Inkling Turbo and Ollama models are put to sleep before it starts (onBeforeStart), and it goes to sleep
// itself when idle or when another GPU model is asked for (sleep()). After a stop we wait until the engine
// process is really gone, so the next model never meets a half-freed GPU.

const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFile } = require('node:child_process');

const ROOT = process.env.CAPRI_POLYSTRATA_DIR || 'D:\\Capri\\tools\\polystrata\\v0.2.20-poly.12';
const SERVER = path.join(ROOT, 'PolyStrata-0.2.20-poly.12', 'terminal', 'serve', 'server.py');
const TOOLS = path.join(ROOT, 'PolyStrata-0.2.20-poly.12', 'terminal', 'tools');
const ENGINE = path.join(ROOT, 'strata-poly.exe');
const MODEL = path.join(ROOT, 'models', 'UD-IQ2_XS', 'Qwen4-35B-A3B-UD-IQ2_XS-00001-of-00002.gguf');
const MODEL_PLE = path.join(ROOT, 'models', 'UD-IQ2_XS', 'Qwen4-35B-A3B-UD-IQ2_XS-00002-of-00002.gguf');
const TOKENIZER = path.join(ROOT, 'qwen-tokenizer', 'tokenizer');
const EXPERTS = path.join(ROOT, 'iq2-8k-experts.bin');
const PYTHON = process.env.CAPRI_POLYSTRATA_PYTHON || 'py';
const PYTHON_ARGS = process.env.CAPRI_POLYSTRATA_PYTHON ? [] : ['-3.13'];

const DEFAULT_PORT = 18797;
const IDLE_MS = 5 * 60 * 1000;
const START_TIMEOUT_MS = 180_000;

// Profiles from Codex's bench: 16K uses the q8_0 KV cache (--vram-pool dropped: it died on an 11.7K input);
// 32K/64K use BasinKV (hot FP16 cache in VRAM, int8 cold tier in RAM; it refuses --kv q8_0).
const PROFILES = Object.freeze({
  '16k': { id: '16k', ctx: 16384, args: ['--kv', 'q8_0'] },
  '32k': { id: '32k', ctx: 32768, args: ['--basinkv'] },
  '64k': { id: '64k', ctx: 65536, args: ['--basinkv'] },
});

// capri-qwen4-iq2:poly = 16K; :poly-32k / :poly-64k open the long windows.
const MODEL_RE = /^capri-qwen4-iq2:poly(?:-(32k|64k))?$/i;
const MODEL_NAMES = Object.freeze(['capri-qwen4-iq2:poly', 'capri-qwen4-iq2:poly-32k', 'capri-qwen4-iq2:poly-64k']);

let child = null;
let ready = null;
let idleTimer = null;
let stopping = false;
let activeProfileId = null;
let onIdleStop = null;
let last = { ok: false, port: DEFAULT_PORT, profile: null, error: null, loadMs: 0 };

const port = () => Number(process.env.CAPRI_POLYSTRATA_PORT) || DEFAULT_PORT;
const baseUrl = () => `http://127.0.0.1:${port()}`;

function isTargetModel(model) {
  return MODEL_RE.test(String(model || '').trim());
}

function profileFor(model) {
  const m = MODEL_RE.exec(String(model || '').trim());
  return PROFILES[(m && m[1]) ? m[1].toLowerCase() : '16k'];
}

function available() {
  if (process.env.CAPRI_POLYSTRATA === '0') return false;
  if (process.env.NODE_TEST_CONTEXT && process.env.CAPRI_POLYSTRATA !== '1') return false;
  return [SERVER, ENGINE, MODEL, MODEL_PLE, EXPERTS, path.join(TOKENIZER, 'vocab.json')].every((f) => fs.existsSync(f));
}

/** The names to offer next to Ollama's own models (empty when the engine or the model is missing). */
function installedNames() {
  return available() ? [...MODEL_NAMES] : [];
}

function isRunning() {
  return Boolean(child && child.exitCode === null);
}

/** Called once the engine has gone to sleep on its own (idle): the place to bring Inkling back. */
function setOnIdleStop(fn) {
  onIdleStop = typeof fn === 'function' ? fn : null;
}

function touchIdle() {
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    sleep('idle').then((was) => { if (was) try { onIdleStop?.(); } catch {} });
  }, IDLE_MS);
  idleTimer.unref?.();
}

function configFile(prof) {
  const dir = path.join(ROOT, 'altair-configs');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `qwen-iq2-${prof.id}.json`);
  const cfg = {
    arch: 'qwen4exp',
    tokenizer: TOKENIZER,
    model_name: prof.id === '16k' ? MODEL_NAMES[0] : `${MODEL_NAMES[0]}-${prof.id}`,
    args: ['--model', MODEL, '--max-context', String(prof.ctx), ...prof.args,
      '--expert-profile', EXPERTS, '--tail-skip', '4', '--defer-rank', '4'],
    parallel: 1,
    exe: ENGINE,
    cwd: ROOT,
  };
  fs.writeFileSync(file, JSON.stringify(cfg, null, 2));
  return file;
}

/** The CUDA DLLs the release keeps next to it (cuda\…\bin), first on PATH; its Python packages on PYTHONPATH. */
function engineEnv() {
  const dllDirs = [];
  const walk = (dir, depth) => {
    if (depth > 5) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    if (entries.some((e) => e.isFile() && /\.dll$/i.test(e.name))) dllDirs.push(dir);
    for (const e of entries) if (e.isDirectory() && !/^(jinja2|jsonschema|__pycache__)$/.test(e.name)) walk(path.join(dir, e.name), depth + 1);
  };
  walk(path.join(ROOT, 'cuda'), 0);
  return {
    ...process.env,
    PATH: [...dllDirs, process.env.PATH || ''].join(';'),
    PYTHONPATH: [path.join(ROOT, 'cuda'), TOOLS].join(';'),
    PYTHONUTF8: '1',
  };
}

async function healthy() {
  try {
    const res = await fetch(`${baseUrl()}/v1/models`, { signal: AbortSignal.timeout(1500) });
    return res.ok;
  } catch {
    return false;
  }
}

function engineAlive() {
  return new Promise((resolve) => {
    execFile('tasklist', ['/FI', 'IMAGENAME eq strata-poly.exe', '/FO', 'CSV', '/NH'], { windowsHide: true }, (err, out) => {
      resolve(!err && /strata-poly\.exe/i.test(String(out)));
    });
  });
}

/** Waits until the engine process is gone (the server's job object takes it down); forces it after maxMs. */
async function waitReleased(maxMs = 15_000) {
  const until = Date.now() + maxMs;
  while (Date.now() < until) {
    if (!(await engineAlive())) return true;
    await new Promise((r) => setTimeout(r, 400));
  }
  await new Promise((resolve) => execFile('taskkill', ['/F', '/T', '/IM', 'strata-poly.exe'], { windowsHide: true }, () => resolve()));
  return !(await engineAlive());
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
  return Boolean(proc);
}

/** Puts the engine to sleep and waits for the GPU to be free. Resolves true if it was running. */
async function sleep(reason = 'handoff') {
  if (!child && !ready) return false;
  stop(reason);
  await waitReleased();
  return true;
}

async function ensure({ model, onBeforeStart } = {}) {
  const prof = profileFor(model);
  if (isRunning() && activeProfileId === prof.id && await healthy()) {
    touchIdle();
    return { ok: true, profile: prof, loadMs: 0 };
  }
  if (isRunning() && activeProfileId !== prof.id) await sleep('profile-switch');
  if (ready) {
    const ok = await ready;
    return { ok, profile: prof, loadMs: last.loadMs || 0 };
  }
  if (!available()) {
    last = { ok: false, port: port(), profile: prof.id, error: 'PolyStrata, the IQ2 model or its tokenizer is missing', loadMs: 0 };
    return { ok: false, profile: prof, loadMs: 0 };
  }
  if (typeof onBeforeStart === 'function') await onBeforeStart().catch(() => {});
  // an engine left by a crashed Electron would hold the GPU
  if (await engineAlive()) await waitReleased(1000);

  stopping = false;
  const t0 = Date.now();
  const proc = spawn(PYTHON, [...PYTHON_ARGS, SERVER, '--engine', 'strata', '--config', configFile(prof),
    '--host', '127.0.0.1', '--port', String(port()), '--offline', '--no-api-key'], {
    cwd: ROOT, env: engineEnv(), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  child = proc;
  activeProfileId = prof.id;
  let tail = '';
  const keep = (d) => { tail = (tail + d.toString()).slice(-1500); };
  proc.stdout.on('data', keep);
  proc.stderr.on('data', keep);

  ready = new Promise((resolve) => {
    const poll = async () => {
      if (child !== proc) return resolve(false);
      if (await healthy()) {
        last = { ok: true, port: port(), profile: prof.id, ctx: prof.ctx, loadMs: Date.now() - t0, error: null };
        touchIdle();
        if (process.argv.includes('--dev')) console.log(`[polystrata] ready qwen-iq2 ${prof.id} load=${last.loadMs}ms`);
        return resolve(true);
      }
      if (Date.now() - t0 > START_TIMEOUT_MS) {
        last = { ok: false, port: port(), profile: prof.id, error: 'polystrata startup timeout', loadMs: Date.now() - t0 };
        sleep('timeout');
        return resolve(false);
      }
      setTimeout(poll, 500);
    };
    poll();
    proc.on('exit', (code) => {
      if (child === proc) { child = null; ready = null; activeProfileId = null; }
      if (stopping) return resolve(false);
      last = { ok: false, port: port(), profile: prof.id, error: `exited (${code}) ${tail.replace(/\s+/g, ' ').slice(-300)}`.trim(), loadMs: 0 };
      console.warn('[polystrata]', last.error);
      resolve(false);
    });
  });
  const ok = await ready;
  return { ok, profile: prof, loadMs: last.loadMs || 0 };
}

function effortFor(think) {
  if (think === false || think === 0 || think === 'false' || think === 'off' || think === 'none') return 'none';
  if (think === true) return 'high';
  const s = String(think ?? '').trim().toLowerCase();
  if (s === 'max') return 'xhigh';
  return ['minimal', 'low', 'medium', 'high', 'xhigh'].includes(s) ? s : 'low';
}

function toOpenAiMessages(messages) {
  let seq = 0;
  const ids = [];
  return (Array.isArray(messages) ? messages : []).map((m) => {
    if (!m || typeof m !== 'object') return m;
    if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length) {
      return {
        role: 'assistant',
        content: m.content || '',
        tool_calls: m.tool_calls.map((tc) => {
          const id = tc.id || `call_${++seq}`;
          ids.push(id);
          const fn = tc.function || {};
          return { id, type: 'function', function: { name: fn.name || '', arguments: typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments || {}) } };
        }),
      };
    }
    if (m.role === 'tool') return { role: 'tool', tool_call_id: m.tool_call_id || ids.shift() || `call_${++seq}`, content: String(m.content || '') };
    return { role: m.role, content: String(m.content ?? '') };
  });
}

function parseArgs(raw) {
  if (raw && typeof raw === 'object') return raw;
  const s = String(raw || '').trim();
  if (!s) return {};
  try { return JSON.parse(s); } catch { return { _raw: s }; }
}

/** One streamed turn: { text, thinking, toolCalls, usage } — the shape ollama.chatTurn returns. */
async function chatTurn({ model, messages, tools = null, numPredict = 2048, think = 'low', onUsage = null, onThinking = null, onBeforeStart = null }, onDelta = () => {}, signal) {
  const start = await ensure({ model, onBeforeStart });
  if (!start.ok) throw new Error(`Qwen 4 (PolyStrata) не запустилась: ${last.error || 'неизвестная причина'}`);
  const prof = start.profile;
  const effort = effortFor(think);
  const hasTools = Array.isArray(tools) && tools.length > 0;
  const res = await fetch(`${baseUrl()}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: model || MODEL_NAMES[0],
      messages: toOpenAiMessages(messages),
      stream: true,
      stream_options: { include_usage: true },
      max_tokens: numPredict > 0 ? numPredict : 2048,
      temperature: hasTools ? 0.35 : 0.85,
      reasoning_effort: effort,
      ...(hasTools ? { tools } : {}),
    }),
    signal,
  });
  if (!res.ok) throw new Error(`Qwen 4 (PolyStrata) ${res.status}: ${(await res.text().catch(() => '')).slice(0, 240)}`);
  touchIdle();
  const decoder = new TextDecoder();
  let buffer = '';
  let text = '';
  let thinking = '';
  let finish = '';
  let raw = null;
  const calls = new Map();
  for await (const chunk of res.body) {
    buffer += decoder.decode(chunk, { stream: true });
    let nl;
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;
      let obj;
      try { obj = JSON.parse(payload); } catch { continue; }
      if (obj.error) throw new Error(obj.error.message || String(obj.error));
      if (obj.usage) raw = obj.usage;
      const choice = obj.choices?.[0];
      if (!choice) continue;
      if (choice.finish_reason) finish = choice.finish_reason;
      const d = choice.delta || {};
      if (d.reasoning_content) { thinking += d.reasoning_content; try { onThinking?.(d.reasoning_content); } catch {} }
      if (d.content) { text += d.content; onDelta(d.content); }
      for (const tc of Array.isArray(d.tool_calls) ? d.tool_calls : []) {
        const i = Number.isInteger(tc.index) ? tc.index : 0;
        const cur = calls.get(i) || { id: '', name: '', arguments: '' };
        if (tc.id) cur.id = tc.id;
        if (tc.function?.name) cur.name += tc.function.name;
        if (tc.function?.arguments) cur.arguments += tc.function.arguments;
        calls.set(i, cur);
      }
    }
  }
  signal?.throwIfAborted();
  touchIdle();
  const toolCalls = [...calls.entries()].sort((a, b) => a[0] - b[0])
    .map(([, tc]) => ({ id: tc.id || undefined, function: { name: tc.name.trim(), arguments: parseArgs(tc.arguments) } }))
    .filter((tc) => tc.function.name);
  const usage = {
    model: model || MODEL_NAMES[0],
    promptTokens: raw?.prompt_tokens ?? null,
    evalTokens: raw?.completion_tokens ?? null,
    numCtx: prof.ctx,
    ...(start.loadMs > 0 && { loadDurationNs: start.loadMs * 1e6 }),
    ...(finish && { doneReason: finish }),
    ...(thinking.length > 0 && { thinkingChars: thinking.length }),
    engine: 'polystrata',
    polyProfile: prof.id,
    reasoningEffort: effort,
  };
  try { onUsage?.(usage); } catch {}
  return { text, thinking, toolCalls, usage };
}

/** A step as JSON held to `schema` (agent.js). The server checks the schema after generating. */
async function jsonChat({ model, messages, schema = null, temperature = 0.2, numPredict = 400, onBeforeStart = null }, signal) {
  const start = await ensure({ model, onBeforeStart });
  if (!start.ok) throw new Error(`Qwen 4 (PolyStrata) не запустилась: ${last.error || 'неизвестная причина'}`);
  const res = await fetch(`${baseUrl()}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: model || MODEL_NAMES[0],
      messages: toOpenAiMessages(messages),
      stream: false,
      max_tokens: Math.max(Number(numPredict) || 400, 512),
      temperature,
      reasoning_effort: 'none',
      ...(schema ? { response_format: { type: 'json_schema', json_schema: { name: 'capri_json', schema } } } : {}),
    }),
    signal,
  });
  if (!res.ok) throw new Error(`Qwen 4 (PolyStrata) ${res.status}: ${(await res.text().catch(() => '')).slice(0, 200)}`);
  touchIdle();
  const json = await res.json();
  if (json.error) throw new Error(json.error.message || String(json.error));
  // the model sometimes wraps the object in a ```json fence (Codex's bench): hand back the object itself
  return String(json.choices?.[0]?.message?.content || '').trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, '$1');
}

function status() {
  return { ...last, running: isRunning(), available: available(), profile: activeProfileId };
}

module.exports = {
  PROFILES,
  MODEL_NAMES,
  isTargetModel,
  profileFor,
  available,
  installedNames,
  isRunning,
  setOnIdleStop,
  ensure,
  stop,
  sleep,
  chatTurn,
  jsonChat,
  effortFor,
  status,
};
