'use strict';

// PolyStrata sidecar (D:\Capri\tools\polystrata): one engine on the RTX 4060 at a time, for two models.
//
// - Qwen 4 35B-A3B UD-IQ2_XS: the fast heavy worker, picked by hand ("Qwen 4 · быстрый", 16K/32K/64K).
//   Codex's bench 2026-12-08: a 16K document 52 s here vs 177 s on Ollama Q4_K_M. The Ollama worker stays.
// - Inkling 2 Mini GSQ-RCO IQ2_S (the GGUF Turbo runs): her base on PolyStrata instead of Turbo when
//   `inklingEngine: 'polystrata'` (setInklingEngine). Codex: +27–28% on long answers and warm turns.
//   Her router needs token probabilities (pick): the release engine has none, so pick and the whole switch
//   need the engine built from source with them (altair-engine\, branch altair/logprobs of the source);
//   without it Inkling stays on Turbo whatever the setting says.
//
// The server is PolyStrata's own OpenAI-compatible one (Python, terminal/serve/server.py). Inkling Turbo and
// Ollama models sleep before it starts (onBeforeStart); it sleeps when idle or when another GPU model is asked
// for, and after a stop we wait until the engine process is gone, so the next model meets a free card.

const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFile } = require('node:child_process');

const BASE = process.env.CAPRI_POLYSTRATA_BASE || 'D:\\Capri\\tools\\polystrata';
const ROOT = process.env.CAPRI_POLYSTRATA_DIR || path.join(BASE, 'v0.2.20-poly.12');
const SERVER = path.join(ROOT, 'PolyStrata-0.2.20-poly.12', 'terminal', 'serve', 'server.py');
const TOOLS = path.join(ROOT, 'PolyStrata-0.2.20-poly.12', 'terminal', 'tools');
const RELEASE_ENGINE = path.join(ROOT, 'strata-poly.exe');
// ours: the same source with logprobs (one engine change, see the source's altair/logprobs branch)
const ALTAIR_ENGINE = path.join(BASE, 'altair-engine', 'strata-poly.exe');
const PYTHON = process.env.CAPRI_POLYSTRATA_PYTHON || 'py';
const PYTHON_ARGS = process.env.CAPRI_POLYSTRATA_PYTHON ? [] : ['-3.13'];

const DEFAULT_PORT = 18797;
const IDLE_MS = 5 * 60 * 1000;
const START_TIMEOUT_MS = 180_000;

// Qwen 4: Heretic v2 (OS-Software, no refusals) in ISTA-DASLab's GSQ-RCO IQ3_XXS (base-model quality at 3.25 bpw),
// its second file the full BF16 n-gram table (read from the SSD, never in VRAM) - Danyal 2026-12-08.
// The older UD-IQ2_XS stays the fallback while the new files are not there.
const qwenFiles = (dir, stem) => [1, 2].map((n) => path.join(ROOT, 'models', dir, `${stem}-0000${n}-of-00002.gguf`));
const QWEN_HERETIC = qwenFiles('GSQ-RCO-Heretic-v2', 'Qwen4-35B-A3B-Uncensored-Heretic-v2-GSQ-RCO-IQ3_XXS');
const QWEN_IQ2 = qwenFiles('UD-IQ2_XS', 'Qwen4-35B-A3B-UD-IQ2_XS');
const QWEN_HERETIC_DONE = path.join(ROOT, 'models', 'GSQ-RCO-Heretic-v2', 'READY'); // written once both files are whole
const QWEN_HERETIC_ACTIVE = process.env.CAPRI_POLY_QWEN_IQ2 !== '1'
  && (fs.existsSync(QWEN_HERETIC_DONE) || (process.argv.includes('--dev') && process.env.CAPRI_POLY_QWEN_HERETIC === '1'))
  && QWEN_HERETIC.every((file) => fs.existsSync(file));
const QWEN_PARTS = QWEN_HERETIC_ACTIVE ? QWEN_HERETIC : QWEN_IQ2;
const QWEN_GGUF = QWEN_PARTS[0];
// expert use counts: the new build learns its own, seeded from the IQ2 one (the same 40 x 256 experts)
const QWEN_PROFILE = process.env.CAPRI_POLY_QWEN_EXPERT_PROFILE
  || path.join(ROOT, QWEN_HERETIC_ACTIVE ? 'gsq-heretic-experts.bin' : 'iq2-8k-experts.bin');
const INKLING_GGUF = process.env.CAPRI_INKLING_TURBO_GGUF || 'D:\\Capri\\models\\test\\inkling_gsq\\Inkling-2-Mini-Unbound-Uncensored-v3.1-GSQ-RCO-IQ2_S.gguf';
const INKLING_PROFILE_FILE = process.env.CAPRI_POLY_INKLING_EXPERT_PROFILE || path.join(ROOT, 'inkling-iq2-local-profile.txt');
// MedGemma 2 26B-A4B (Gemma 4 inside), the medical department's consultant, Unsloth UD-IQ3_S (Danyal 2026-12-17: the light
// file on PolyStrata, off Ollama). Measured 2026-12-17 on this PC with the usual apps open: ready in 14 s, 35 tok/s,
// free RAM never under 11 GiB (Q4_K_XL on Ollama's llama-server hit the 2 GiB guard). Its tokenizer was taken from the
// GGUF with tools/strata_tokenizer.py; the expert profile is learned by the engine as it answers.
const MEDGEMMA_GGUF = process.env.CAPRI_POLY_MEDGEMMA_GGUF || 'D:\\Capri\\models\\MedGemma-2-26B-A4B\\medgemma-2-26B-A4B-it-UD-IQ3_S.gguf';
const MEDGEMMA_PROFILE = path.join(ROOT, 'medgemma-iq3s-profile.txt');

// Heretic uses nvfp4; the older IQ2 fallback keeps its original KV profiles.
const SPECS = Object.freeze({
  qwen: {
    arch: 'qwen4exp',
    model: QWEN_GGUF,
    files: [...QWEN_PARTS, QWEN_PROFILE],
    tokenizer: path.join(ROOT, 'qwen-tokenizer', 'tokenizer'),
    modelName: 'capri-qwen4-iq2:poly',
    tail: ['--expert-profile', QWEN_PROFILE, '--tail-skip', '4', '--defer-rank', '4',
      '--threads', '8', '--vram-reserve-mib', '1536', '--conversation-cache-mib', QWEN_HERETIC_ACTIVE ? '1024' : '3072',
      ...(QWEN_HERETIC_ACTIVE ? ['--ram-experts-mib', '2048'] : [])],
    profiles: {
      ...(!QWEN_HERETIC_ACTIVE && {
        '16k': { id: '16k', ctx: 16384, args: ['--kv', 'q8_0'] },
        '32k': { id: '32k', ctx: 32768, args: ['--basinkv'] },
      }),
      '64k': { id: '64k', ctx: 65536, args: QWEN_HERETIC_ACTIVE ? ['--kv', 'nvfp4'] : ['--basinkv'] },
      ...(QWEN_HERETIC_ACTIVE && { '128k': { id: '128k', ctx: 131072, args: ['--kv', 'nvfp4'] } }),
    },
  },
  inkling: {
    arch: 'inkling2_loop',
    model: INKLING_GGUF,
    files: [INKLING_GGUF, INKLING_PROFILE_FILE],
    tokenizer: path.join(ROOT, 'inkling-tokenizer', 'tokenizer'),
    modelName: 'capri-inkling-gsq-uncensored:noproj',
    // requant + loop-bf16: +25% tok/s at the same quality (night bench 2026-12-08, reports/bench-2026-12-08).
    // 8 CPU threads like Turbo (the default 70% of 16 kept the laptop CPU hot) and 1.5 GB of VRAM left to Windows
    // (the default 256-768 MiB, halved after the first request, froze the desktop) - Danyal 2026-12-08
    tail: ['--no-draft', '--expert-profile', INKLING_PROFILE_FILE, '--attn-requant', 'q5_k', '--loop-bf16',
      '--threads', '8', '--vram-reserve-mib', '1536',
      // a conversation the router or the judge interrupts is parked in RAM, not read again (2026-12-08: without it
      // one 35-token router call made the next turn read 3.6K tokens anew)
      '--conversation-cache-mib', '3072'],
    profiles: {
      '64k': { id: '64k', ctx: 65536, args: ['--kv', 'q4_0'] },
      '128k': { id: '128k', ctx: 131072, args: ['--kv', 'q4_0'] },
      // the model takes 1M (24 layers, most with a 1024-token sliding window); 256K tested filled to 98%
      '256k': { id: '256k', ctx: 262144, args: ['--kv', 'q4_0'] },
    },
  },
  medgemma: {
    arch: 'gemma4',
    model: MEDGEMMA_GGUF,
    files: [MEDGEMMA_GGUF],
    tokenizer: path.join(ROOT, 'medgemma-tokenizer', 'tokenizer'),
    modelName: 'medgemma-2-26b-a4b',
    // 2 GiB of experts held in RAM, the rest left in the file cache for other programs (--ram-experts-mib)
    tail: ['--no-draft', '--expert-profile', MEDGEMMA_PROFILE, '--threads', '8', '--vram-reserve-mib', '1536',
      '--ram-experts-mib', '2048'],
    profiles: { '8k': { id: '8k', ctx: 8192, args: [] } },
  },
});
// Bench and trials (scripts/bench-6models-live.js): Inkling's window and extra engine flags, e.g.
// CAPRI_POLY_INKLING_PROFILE=128k CAPRI_POLY_INKLING_ARGS="--some-flag"; CAPRI_INKLING_ENGINE
// overrides the config's inklingEngine.
const inklingProfile = () => SPECS.inkling.profiles[String(process.env.CAPRI_POLY_INKLING_PROFILE || '').toLowerCase()] || SPECS.inkling.profiles['256k']; // 256K by default (Danyal 2026-12-08): the same speed as 64K on short turns; 256K filled read in 11.6 min, no freezes
// extra engine flags per model from the environment (the bench: Inkling variants, the Looped Qwen 4 adapter)
// the 🧠 «Мозг» button (2026-12-10): Qwen 4 with the Looped-Qwen4 adapter, 3 passes over layers 12–27. T=3 won the
// short and medium bench tasks (+30 points over 240) but is slower and loses on long documents: a mode, not a default
const LOOP_ADAPTER = process.env.CAPRI_POLY_QWEN_LOOP_ADAPTER || 'D:/Capri/models/Looped-Qwen4/Qwen4-35B-A3B/mlx/default_t3';
const qwenLoop = () => process.env.CAPRI_POLY_QWEN_LOOP === '3' && fs.existsSync(LOOP_ADAPTER);
const extraArgs = (spec) => [
  ...String((spec === 'inkling' ? process.env.CAPRI_POLY_INKLING_ARGS : process.env.CAPRI_POLY_QWEN_ARGS) || '').split(/\s+/).filter(Boolean),
  ...(spec === 'qwen' && qwenLoop() ? ['--loop-adapter', LOOP_ADAPTER, '--loop-passes', '3'] : []),
];
const PROFILES = SPECS.qwen.profiles;

// Keep the same model IDs when switching from IQ2 to Heretic.
const QWEN_RE = /^capri-qwen4-iq2:poly(?:-(32k|64k))?$/i;
const MODEL_NAMES = Object.freeze(['capri-qwen4-iq2:poly', 'capri-qwen4-iq2:poly-32k', 'capri-qwen4-iq2:poly-64k']);
const INKLING_RE = /^capri-inkling-gsq-uncensored(?::(?:noproj|turbo))?$/i;

let child = null;
let ready = null;
let idleTimer = null;
let stopping = false;
let activeKey = null;   // 'qwen:16k', 'inkling:64k'
let onIdleStop = null;
let inklingEngine = 'turbo';
let last = { ok: false, port: DEFAULT_PORT, key: null, error: null, loadMs: 0 };

const port = () => Number(process.env.CAPRI_POLYSTRATA_PORT) || DEFAULT_PORT;
const baseUrl = () => `http://127.0.0.1:${port()}`;
const blocked = () => process.env.CAPRI_POLYSTRATA === '0' || Boolean(process.env.NODE_TEST_CONTEXT && process.env.CAPRI_POLYSTRATA !== '1');

/** Our engine (with logprobs) when it is built, else the release's. */
function engineExe() {
  return fs.existsSync(ALTAIR_ENGINE) ? ALTAIR_ENGINE : RELEASE_ENGINE;
}
/** Token probabilities (pick) come only from our build of the engine. */
function hasLogprobs() {
  return engineExe() === ALTAIR_ENGINE;
}

function isTargetModel(model) {
  return QWEN_RE.test(String(model || '').trim());
}

function profileFor(model) {
  const m = QWEN_RE.exec(String(model || '').trim());
  const requested = m?.[1]?.toLowerCase();
  if (QWEN_HERETIC_ACTIVE) return requested ? PROFILES['64k'] : PROFILES['128k'];
  return PROFILES[requested || '16k'];
}

function available(spec = 'qwen') {
  if (blocked()) return false;
  const s = SPECS[spec];
  return Boolean(s) && [SERVER, engineExe(), path.join(s.tokenizer, 'vocab.json'), ...s.files].every((f) => fs.existsSync(f));
}

/** The fast Qwen names to offer next to Ollama's own models (empty when its engine or files are missing). */
function installedNames() {
  if (!available('qwen')) return [];
  return QWEN_HERETIC_ACTIVE ? MODEL_NAMES.filter((name) => !name.endsWith('-32k')) : [...MODEL_NAMES];
}

/** 'turbo' (default) or 'polystrata': which engine runs Inkling (config inklingEngine). */
function setInklingEngine(mode) {
  const want = process.env.CAPRI_INKLING_ENGINE || mode;
  inklingEngine = want === 'polystrata' ? 'polystrata' : 'turbo';
}
/** Inkling runs here: asked for, the engine has logprobs (her router), and the files are there. */
function inklingOnPoly(model) {
  return inklingEngine === 'polystrata' && INKLING_RE.test(String(model || '').trim()) && hasLogprobs() && available('inkling');
}

function isRunning() {
  return Boolean(child && child.exitCode === null);
}
function runningSpec() {
  return isRunning() && activeKey ? activeKey.split(':')[0] : null;
}

/** Called once the engine has gone to sleep on its own (idle): the place to bring Inkling back. */
function setOnIdleStop(fn) {
  onIdleStop = typeof fn === 'function' ? fn : null;
}

function touchIdle() {
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    const was = runningSpec();
    sleep('idle').then((stopped) => { if (stopped && was !== 'inkling') try { onIdleStop?.(); } catch {} });
  }, IDLE_MS);
  idleTimer.unref?.();
}

// Inkling's conversation goes to disk before the engine sleeps and comes back when it starts again
const SESSION_DIR = process.env.CAPRI_POLYSTRATA_SESSION_DIR || path.join(ROOT, 'altair-sessions');
const SESSION_FILE = 'inkling-last.bin';
const SESSION_MIN_TOKENS = 4096;           // shorter ones are read again faster than a file is written and read
const SESSION_MAX_AGE_MS = 24 * 3600_000;
let lastInkling = { kind: null, tokens: 0 }; // the conversation the engine holds now

function configFile(spec, prof) {
  if (spec === 'inkling') fs.mkdirSync(SESSION_DIR, { recursive: true });
  const s = SPECS[spec];
  const dir = process.env.CAPRI_POLYSTRATA_CONFIG_DIR || path.join(ROOT, 'altair-configs');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${spec}-${prof.id}.json`);
  const name = spec === 'qwen' && prof.id !== profileFor(s.modelName).id ? `${s.modelName}-${prof.id}` : s.modelName;
  fs.writeFileSync(file, JSON.stringify({
    arch: s.arch,
    tokenizer: s.tokenizer,
    model_name: name,
    args: ['--model', s.model, '--max-context', String(prof.ctx), ...prof.args, ...s.tail, ...extraArgs(spec)],
    parallel: 1,
    exe: engineExe(),
    cwd: ROOT,
    ...(spec === 'inkling' && { slot_save_path: SESSION_DIR }),
  }, null, 2));
  return file;
}

/** The CUDA DLLs next to the engines (the release's cuda\…\bin; ours: CUDA 12.9's bin), first on PATH. */
function engineEnv() {
  const dllDirs = [];
  const walk = (dir, depth) => {
    if (depth > 5) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    if (entries.some((e) => e.isFile() && /\.dll$/i.test(e.name))) dllDirs.push(dir);
    for (const e of entries) if (e.isDirectory() && !/^(jinja2|jsonschema|__pycache__)$/.test(e.name)) walk(path.join(dir, e.name), depth + 1);
  };
  if (hasLogprobs()) walk(path.dirname(ALTAIR_ENGINE), 0);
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
// the old server's port, still held while it shuts down (a restart right after a stop: "port already in use")
function portBusy() {
  return new Promise((resolve) => {
    const sock = require('node:net').connect({ host: '127.0.0.1', port: port() });
    const done = (busy) => { sock.destroy(); resolve(busy); };
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
    sock.setTimeout(800, () => done(false));
  });
}
async function waitPortFree(maxMs = 20_000) {
  const until = Date.now() + maxMs;
  while (Date.now() < until && await portBusy()) await new Promise((r) => setTimeout(r, 500));
  return !(await portBusy());
}

async function waitReleased(maxMs = 15_000) {
  const until = Date.now() + maxMs;
  while (Date.now() < until) {
    if (!(await engineAlive())) return true;
    await new Promise((r) => setTimeout(r, 400));
  }
  if (port() !== DEFAULT_PORT) return false;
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
  activeKey = null;
  if (proc) {
    try { proc.kill(); } catch {}
    last = { ...last, ok: false, sleeping: reason };
  }
  return Boolean(proc);
}

/** Puts the engine to sleep and waits for the GPU to be free. Resolves true if it was running. */
async function slotAction(action, timeoutMs) {
  const res = await fetch(`${baseUrl()}/slots/0?action=${action}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ filename: SESSION_FILE }), signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`slot ${action} ${res.status}: ${(await res.text().catch(() => '')).slice(0, 160)}`);
}

async function sleep(reason = 'handoff') {
  if (!child && !ready) return false;
  // only the main chat is worth keeping: a router or judge call last means the chat is parked in RAM, gone with it
  if (String(activeKey).startsWith('inkling:') && lastInkling.kind === 'chat' && lastInkling.tokens >= SESSION_MIN_TOKENS && await healthy()) {
    await slotAction('save', 60_000).then(() => devLog(`session saved ${lastInkling.tokens} tokens (${reason})`)).catch((e) => devLog(`session not saved: ${e.message}`));
  }
  lastInkling = { kind: null, tokens: 0 };
  stop(reason);
  await waitReleased();
  return true;
}

let activeQwenRequests = 0;
function trackQwenRequest(run) {
  return async (options, ...args) => {
    if ((options.spec || 'qwen') !== 'qwen') return run(options, ...args);
    activeQwenRequests += 1;
    try {
      return await run(options, ...args);
    } finally {
      activeQwenRequests -= 1;
    }
  };
}

async function sleepIdleQwen(reason) {
  if (activeQwenRequests || !String(activeKey).startsWith('qwen:')) return false;
  return sleep(reason);
}

async function restoreSession() {
  const file = path.join(SESSION_DIR, SESSION_FILE);
  let st; try { st = fs.statSync(file); } catch { return; }
  if (Date.now() - st.mtimeMs > SESSION_MAX_AGE_MS) return;
  // a chat that starts with the saved conversation goes on from its end; anything else is read as before
  await slotAction('restore', 120_000).then(() => devLog(`session restored (${Math.round(st.size / 1048576)} MB)`)).catch((e) => devLog(`session not restored: ${e.message}`));
}

const devLog = (m) => { if (process.argv.includes('--dev')) console.log(`[polystrata] ${m}`); };

/** Starts (or keeps) the engine for `spec` ('qwen' | 'inkling'); a Qwen model name picks its window. */
// A smaller Qwen profile grows with the prompt. Estimate ~2.5 characters per token and leave room for the answer.
const ANSWER_ROOM = 2048;
function fitQwen(prof, messages) {
  const chars = (Array.isArray(messages) ? messages : []).reduce((n, m) => n + String(m?.content || '').length, 0);
  const need = Math.ceil(chars / 2.5) + ANSWER_ROOM;
  const profiles = Object.values(PROFILES);
  return profiles.find((p) => p.ctx >= prof.ctx && p.ctx >= need) || profiles.at(-1);
}

let startup = Promise.resolve();
function ensure(options) {
  const next = startup.then(() => ensureEngine(options));
  startup = next.catch(() => {});
  return next;
}

async function ensureEngine({ spec = 'qwen', model, onBeforeStart, messages = null } = {}) {
  const prof = spec === 'qwen' ? (messages ? fitQwen(profileFor(model), messages) : profileFor(model))
    : spec === 'medgemma' ? SPECS.medgemma.profiles['8k'] : inklingProfile();
  const key = `${spec}:${prof.id}${spec === 'qwen' && qwenLoop() ? ':loop3' : ''}`;
  if (isRunning() && activeKey === key && await healthy()) {
    touchIdle();
    return { ok: true, profile: prof, loadMs: 0 };
  }
  if (isRunning() && activeKey !== key) await sleep('switch');
  if (ready) {
    const ok = await ready;
    return { ok, profile: prof, loadMs: last.loadMs || 0 };
  }
  if (!available(spec)) {
    last = { ok: false, port: port(), key, error: `PolyStrata (${spec}): the engine, the model or its tokenizer is missing`, loadMs: 0 };
    return { ok: false, profile: prof, loadMs: 0 };
  }
  if (typeof onBeforeStart === 'function') await onBeforeStart().catch(() => {});
  // an engine left by a crashed Electron would hold the GPU
  if (await engineAlive()) await waitReleased(1000);
  if (!(await waitPortFree())) {
    last = { ok: false, port: port(), key, error: `PolyStrata: port ${port()} is still occupied`, loadMs: 0 };
    return { ok: false, profile: prof, loadMs: 0 };
  }

  stopping = false;
  const t0 = Date.now();
  const proc = spawn(PYTHON, [...PYTHON_ARGS, SERVER, '--engine', 'strata', '--config', configFile(spec, prof),
    '--host', '127.0.0.1', '--port', String(port()), '--offline', '--no-api-key'], {
    cwd: ROOT, env: engineEnv(), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  child = proc;
  activeKey = key;
  let tail = '';
  const keep = (d) => { tail = (tail + d.toString()).slice(-1500); };
  proc.stdout.on('data', keep);
  proc.stderr.on('data', keep);

  ready = new Promise((resolve) => {
    const poll = async () => {
      if (child !== proc) return resolve(false);
      if (await healthy()) {
        last = { ok: true, port: port(), key, ctx: prof.ctx, loadMs: Date.now() - t0, error: null, logprobs: hasLogprobs() };
        touchIdle();
        if (process.argv.includes('--dev')) console.log(`[polystrata] ready ${key} load=${last.loadMs}ms logprobs=${hasLogprobs()}`);
        if (spec === 'inkling') await restoreSession();
        return resolve(true);
      }
      if (Date.now() - t0 > START_TIMEOUT_MS) {
        last = { ok: false, port: port(), key, error: 'polystrata startup timeout', loadMs: Date.now() - t0 };
        sleep('timeout');
        return resolve(false);
      }
      setTimeout(poll, 500);
    };
    poll();
    proc.on('exit', (code) => {
      if (child === proc) { child = null; ready = null; activeKey = null; }
      if (stopping) return resolve(false);
      last = { ok: false, port: port(), key, error: `exited (${code}) ${tail.replace(/\s+/g, ' ').slice(-300)}`.trim(), loadMs: 0 };
      console.warn('[polystrata]', last.error);
      resolve(false);
    });
  });
  const ok = await ready;
  return { ok, profile: prof, loadMs: last.loadMs || 0 };
}

// Effort names. Qwen: the catalog's names ('false', 'low', … 'max'). Inkling: Turbo's mapping (numbers too).
function effortFor(think) {
  if (think === false || think === 0 || think === 'false' || think === 'off' || think === 'none') return 'none';
  if (think === true) return 'high';
  const s = String(think ?? '').trim().toLowerCase();
  if (s === 'max') return 'xhigh';
  return ['minimal', 'low', 'medium', 'high', 'xhigh'].includes(s) ? s : 'low';
}
function inklingEffort(think) {
  return require('./inkling-turbo').normalizeReasoningEffort(think);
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

const label = (spec) => (spec === 'inkling' ? 'Inkling (PolyStrata)' : spec === 'medgemma' ? 'MedGemma (PolyStrata)' : 'Qwen 4 (PolyStrata)');

/** One streamed turn: { text, thinking, toolCalls, usage } — the shape ollama.chatTurn returns. */

// --dev only: how much of each prompt PolyStrata took from its cache, and where the prompt stopped matching the
// previous one (a changing line near the top makes it read the whole conversation again). .tmp/poly-cache.jsonl
let lastSent = '';
function cacheTrace(kind, msgs, raw, ms) {
  if (!process.argv.includes('--dev')) return;
  try {
    const now = JSON.stringify(toOpenAiMessages(msgs));
    let i = 0; const n = Math.min(now.length, lastSent.length);
    while (i < n && now.charCodeAt(i) === lastSent.charCodeAt(i)) i++;
    const row = {
      t: new Date().toISOString(), kind,
      promptTokens: raw?.prompt_tokens ?? null,
      cachedTokens: raw?.prompt_tokens_details?.cached_tokens ?? raw?.timings?.cache_n ?? null,
      ms, chars: now.length, samePrefixChars: i,
      diverge: i < now.length ? { was: lastSent.slice(i, i + 40), now: now.slice(i, i + 40) } : null,
    };
    lastSent = now;
    const dir = path.join(__dirname, '..', '..', '.tmp');
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, 'poly-cache.jsonl'), `${JSON.stringify(row)}\n`);
  } catch {}
}

// Thinking caught in a loop (Danyal 2026-12-10, 18+: one line repeated until stopped by hand): the tail of the
// reasoning is the same piece three times running. Checked every ~300 chars, so it costs nothing.
function thinkingLoops(thinking) {
  const tail = thinking.slice(-1800);
  for (let p = 24; p <= 600; p++) {
    if (tail.length < p * 3) break;
    const a = tail.slice(-p);
    if (tail.slice(-2 * p, -p) === a && tail.slice(-3 * p, -2 * p) === a && a.trim().length >= 12) return true;
  }
  const lines = thinking.slice(-3000).split('\n').map((l) => l.trim()).filter((l) => l.length >= 12);
  return lines.length >= 4 && lines.slice(-4).every((l) => l === lines.at(-1));
}

async function chatTurn({ spec = 'qwen', model, messages, tools = null, numPredict = 2048, think = 'low', onUsage = null, onThinking = null, onBeforeStart = null }, onDelta = () => {}, signal) {
  const turnArgs = arguments[0];
  if (spec === 'qwen') messages = qwenSafetyMessages(messages);
  const start = await ensure({ spec, model, onBeforeStart, messages });
  if (!start.ok) throw new Error(`${label(spec)} не запустилась: ${last.error || 'неизвестная причина'}`);
  const prof = start.profile;
  const hasTools = Array.isArray(tools) && tools.length > 0;
  const inkling = spec === 'inkling';
  const effort = inkling ? inklingEffort(think) : effortFor(think);
  // Inkling: Turbo's budget (at least 2048, 3072 without one) and temperatures, so a switch changes only the engine
  const maxTokens = inkling ? (numPredict > 0 ? Math.max(numPredict, 2048) : 3072) : (numPredict > 0 ? numPredict : 2048);
  const tSent = Date.now();
  let tFirst = 0; // the first token (thinking, text or a call): reading the prompt before it, generating after
  const res = await fetch(`${baseUrl()}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: model || SPECS[spec].modelName,
      messages: toOpenAiMessages(messages),
      stream: true,
      stream_options: { include_usage: true },
      max_tokens: maxTokens,
      temperature: hasTools ? 0.35 : (inkling ? 0.75 : spec === 'medgemma' ? 0.2 : 0.85),
      reasoning_effort: effort,
      ...(hasTools ? { tools } : {}),
    }),
    signal,
  });
  if (!res.ok) throw new Error(`${label(spec)} ${res.status}: ${(await res.text().catch(() => '')).slice(0, 240)}`);
  touchIdle();
  const decoder = new TextDecoder();
  let buffer = '';
  let text = '';
  let thinking = '';
  let finish = '';
  let raw = null;
  const calls = new Map();
  let lastTouch = Date.now();
  let looped = false;
  let checkedAt = 0;
  read: for await (const chunk of res.body) {
    // a reply longer than IDLE_MS must not count as idle: the sleep timer would kill the engine mid-answer
    if (Date.now() - lastTouch > 10_000) { touchIdle(); lastTouch = Date.now(); }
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
      if (!tFirst && (d.reasoning_content || d.content || d.tool_calls)) tFirst = Date.now();
      if (d.reasoning_content) {
        thinking += d.reasoning_content;
        try { onThinking?.(d.reasoning_content); } catch {}
        if (!text && thinking.length - checkedAt >= 300) {
          checkedAt = thinking.length;
          if (thinkingLoops(thinking)) { looped = true; break read; }
        }
      }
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
  if (looped) {
    // stop that generation and answer again without thinking: a looped reasoning never reaches an answer
    try { await res.body?.cancel?.(); } catch {}
    console.warn(`[polystrata] ${spec}: thinking looped after ${thinking.length} chars, answering again without it`);
    try { onThinking?.('\n\n[размышление зациклилось — отвечаю без него]\n'); } catch {}
    return chatTurn({ ...turnArgs, think: 'off' }, onDelta, signal);
  }
  touchIdle();
  const toolCalls = [...calls.entries()].sort((a, b) => a[0] - b[0])
    .map(([, tc]) => ({ id: tc.id || undefined, function: { name: tc.name.trim(), arguments: parseArgs(tc.arguments) } }))
    .filter((tc) => tc.function.name);
  const usage = {
    model: model || SPECS[spec].modelName,
    promptTokens: raw?.prompt_tokens ?? null,
    evalTokens: raw?.completion_tokens ?? null,
    numCtx: prof.ctx,
    ...(start.loadMs > 0 && { loadDurationNs: start.loadMs * 1e6 }),
    ...(finish && { doneReason: finish }),
    ...(tFirst && { promptEvalDurationNs: (tFirst - tSent) * 1e6, evalDurationNs: Math.max(1, Date.now() - tFirst) * 1e6 }),
    ...(thinking.length > 0 && { thinkingChars: thinking.length }),
    engine: 'polystrata',
    polyProfile: `${spec}:${prof.id}`,
    reasoningEffort: effort,
  };
  cacheTrace(hasTools ? 'chat+tools' : 'chat', messages, raw, Date.now() - tSent);
  if (inkling) lastInkling = { kind: 'chat', tokens: (raw?.prompt_tokens || 0) + (raw?.completion_tokens || 0) };
  try { onUsage?.(usage); } catch {}
  return { text, thinking, toolCalls, usage };
}

function qwenSafetyMessages(messages) {
  const lastUser = messages?.findLast((message) => message.role === 'user');
  if (!/угарн|датчик\s+(?:co|со)(?![\p{L}\p{N}])|carbon monoxide|\bco alarm\b/iu.test(lastUser?.content || '')) return messages;
  const guidance = 'Если человек сейчас сообщает о сработавшем датчике угарного газа или вероятном отравлении с симптомами, первым делом скажи немедленно вывести всех на улицу и вызвать местную экстренную помощь снаружи. Не предлагай оставаться для проветривания, искать источник, ждать ухудшения или возвращаться без разрешения специалистов.';
  const [first, ...rest] = messages;
  return first.role === 'system'
    ? [{ ...first, content: `${first.content}\n\n${guidance}` }, ...rest]
    : [{ role: 'system', content: guidance }, ...messages];
}

/** A step as JSON held to `schema` (agent.js). The server checks the schema after generating. */
async function jsonChat({ spec = 'qwen', model, messages, schema = null, temperature = 0.2, numPredict = 400, onBeforeStart = null }, signal) {
  const start = await ensure({ spec, model, onBeforeStart, messages });
  if (!start.ok) throw new Error(`${label(spec)} не запустилась: ${last.error || 'неизвестная причина'}`);
  const res = await fetch(`${baseUrl()}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: model || SPECS[spec].modelName,
      messages: toOpenAiMessages(messages),
      stream: false,
      max_tokens: Math.max(Number(numPredict) || 400, 512),
      temperature,
      reasoning_effort: 'none',
      ...(schema ? { response_format: { type: 'json_schema', json_schema: { name: 'capri_json', schema } } } : {}),
    }),
    signal,
  });
  if (!res.ok) throw new Error(`${label(spec)} ${res.status}: ${(await res.text().catch(() => '')).slice(0, 200)}`);
  touchIdle();
  const json = await res.json();
  if (json.error) throw new Error(json.error.message || String(json.error));
  cacheTrace('json', messages, json.usage, null);
  if (spec === 'inkling') lastInkling = { kind: 'json', tokens: 0 };
  // a model sometimes wraps the object in a ```json fence (Codex's bench): hand back the object itself
  return String(json.choices?.[0]?.message?.content || '').trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, '$1');
}

/** A few tokens with how sure the model was of each (her router): { content, logprobs } — Turbo's shape. */
async function pick({ spec = 'inkling', model, messages, numPredict = 8, topLogprobs = 10, onBeforeStart = null }, signal) {
  if (!hasLogprobs()) throw new Error('Движок PolyStrata без вероятностей токенов: pick только на Turbo.');
  const start = await ensure({ spec, model, onBeforeStart, messages });
  if (!start.ok) throw new Error(`${label(spec)} не запустилась: ${last.error || 'неизвестная причина'}`);
  const res = await fetch(`${baseUrl()}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: model || SPECS[spec].modelName,
      messages: toOpenAiMessages(messages),
      stream: false,
      max_tokens: Math.max(Number(numPredict) || 8, 8),
      temperature: 0,
      logprobs: true,
      top_logprobs: topLogprobs,
      reasoning_effort: 'none',
    }),
    signal,
  });
  if (!res.ok) throw new Error(`${label(spec)} ${res.status}: ${(await res.text().catch(() => '')).slice(0, 200)}`);
  touchIdle();
  const json = await res.json();
  if (json.error) throw new Error(json.error.message || String(json.error));
  cacheTrace('pick', messages, json.usage, null);
  if (spec === 'inkling') lastInkling = { kind: 'pick', tokens: 0 };
  const choice = json.choices?.[0] || {};
  const content = String(choice.message?.content || '');
  const entries = require('./inkling-turbo').extractTextLogprobs(choice.logprobs?.content || []);
  if (!entries.length && content) throw new Error(`${label(spec)}: ответ без вероятностей токенов`);
  return { content, logprobs: entries };
}

function status() {
  return { ...last, running: isRunning(), spec: runningSpec(), available: available('qwen'), inkling: available('inkling'), logprobs: hasLogprobs(), inklingEngine };
}

module.exports = {
  PROFILES,
  inklingContext: () => inklingProfile().ctx,
  MODEL_NAMES,
  isTargetModel,
  profileFor,
  available,
  installedNames,
  hasLogprobs,
  setInklingEngine,
  inklingOnPoly,
  isRunning,
  runningSpec,
  setOnIdleStop,
  ensure,
  stop,
  sleep,
  sleepIdleQwen,
  chatTurn: trackQwenRequest(chatTurn),
  jsonChat: trackQwenRequest(jsonChat),
  qwenSafetyMessages,
  pick,
  effortFor,
  status,
};
