'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { execFile, spawn } = require('node:child_process');
const { promisify } = require('node:util');

const exec = promisify(execFile);

const ROOT = path.resolve(__dirname, '..');
const TMP_ROOT = path.join(ROOT, '.tmp');
const BENCH_USER_DATA = path.join(TMP_ROOT, 'bench-userdata');
const BENCH_VAULT_ROOT = path.join(TMP_ROOT, 'bench-vault');
const BENCH_NOTES_DIR = path.join(BENCH_VAULT_ROOT, 'Capri');
const BENCH_PRIVATE_VAULT = path.join(TMP_ROOT, 'bench-private-vault');
const BENCH_WORKDIR = path.join(TMP_ROOT, 'bench-workdir');
const BENCH_OUTPUT = path.join(ROOT, 'reports', 'bench-2026-12', 'micropilot.jsonl');
const BENCH_REPORT = path.join(ROOT, 'reports', 'bench-2026-12', 'МИКРОПИЛОТ.md');

const OLLAMA_BASE = 'http://127.0.0.1:11434';
const BRIDGE_PORT = 8770;
const DEBUG_PORT = 47823;
const MIN_FREE_BYTES = 1.5 * 1024 ** 3;
const TIMEOUT_MS = 240_000;

const MODELS = [
  {
    key: 'e4b',
    label: 'Gemma 4 E4B Heretic stage9-v2 (Q4_K_M)',
    ollamaName: 'capri-e4b-stage9-v2:latest',
    digest: '5d694681de03',
    quant: 'Q4_K_M',
    numCtx: 32768,
    think: false,
  },
  {
    key: '26b',
    label: 'Gemma 4 26B-A4B Heretic (Q4_0)',
    ollamaName: 'hf.co/llmfan46/gemma-4-26B-A4B-it-qat-q4_0-uncensored-heretic-GGUF:Q4_0',
    digest: '69f07a8b6cc1',
    quant: 'Q4_0',
    numCtx: 32768,
    think: false,
  },
  {
    key: 'qwen36',
    label: 'Qwen 3.6 35B-A3B Heretic (Q4_K_S)',
    ollamaName: 'capri-qwen36-heretic:latest',
    digest: '4e242e8f7367',
    quant: 'Q4_K_S',
    numCtx: 32768,
    think: false,
  },
  {
    key: 'inkling_stock',
    label: 'Inkling 2 Mini Unsloth (UD-IQ3_XXS)',
    ollamaName: 'hf.co/unsloth/Inkling-2-Mini-GGUF:UD-IQ3_XXS',
    digest: 'ef5b2bf2917f',
    quant: 'UD-IQ3_XXS',
    numCtx: 16384,
    think: false,
  },
  {
    key: 'inkling_heretic',
    label: 'Inkling 2 Mini JoaoZaokk Heretic (UD-Q4_K_M)',
    ollamaName: 'hf.co/JoaoZaokk/Inkling-2-Mini-Heretic-GGUF:UD-Q4_K_M',
    digest: '7f800b1de300',
    quant: 'UD-Q4_K_M',
    numCtx: 16384,
    think: false,
  },
  {
    key: 'inkling_fixed',
    label: 'Inkling 2 Mini Unsloth Fixed Modelfile (UD-IQ3_XXS)',
    ollamaName: 'capri-inkling-stock:16k',
    digest: 'capri-inkling-stock',
    quant: 'IQ3_XXS',
    numCtx: 16384,
    think: null,
  },
];

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function setupIsolatedEnv() {
  fs.mkdirSync(BENCH_USER_DATA, { recursive: true });
  fs.mkdirSync(BENCH_NOTES_DIR, { recursive: true });
  fs.mkdirSync(path.join(BENCH_VAULT_ROOT, 'GENESIS'), { recursive: true });
  fs.mkdirSync(BENCH_PRIVATE_VAULT, { recursive: true });
  fs.mkdirSync(BENCH_WORKDIR, { recursive: true });

  const realConfigPath = path.join(process.env.APPDATA, 'capri-desktop', 'config.json');
  let baseCfg = {};
  if (fs.existsSync(realConfigPath)) {
    baseCfg = JSON.parse(fs.readFileSync(realConfigPath, 'utf8'));
  }

  const benchCfg = {
    ...baseCfg,
    provider: 'ollama',
    chatModel: 'auto',
    notesDir: BENCH_NOTES_DIR,
    privateVaultDir: BENCH_PRIVATE_VAULT,
    workDir: BENCH_WORKDIR,
    claudeCwd: BENCH_WORKDIR,
    phone: { enabled: true, port: BRIDGE_PORT },
    phoneToken: null,
    telegramToken: null,
    telegramChatId: null,
    morningBrief: { enabled: false, time: '09:00', last: null },
    showNsfw: true,
    rp: false,
    brainShadow: true,
    brainVerdictJudge: 'active',
    brainInfluence: 'ab',
    routerJournal: 'on',
    voice: {
      ...(baseCfg.voice || {}),
      wake: false,
      tts: false,
    },
  };
  fs.writeFileSync(path.join(BENCH_USER_DATA, 'config.json'), JSON.stringify(benchCfg, null, 2), 'utf8');

  // Seed synthetic test notes for O01 in bench-vault (never touches real D:\Obsidian\C.A.P.R.I)
  fs.writeFileSync(
    path.join(BENCH_NOTES_DIR, 'Atlas — Резервное копирование v1.md'),
    [
      '---',
      'тип: проект',
      'обновлено: 2026-11-12',
      '---',
      'Проект Atlas. Резервное копирование v1 (от 12 ноября 2026): интервал каждые 48 часов.',
    ].join('\n'),
    'utf8',
  );
  fs.writeFileSync(
    path.join(BENCH_NOTES_DIR, 'Atlas — Резервное копирование v2.md'),
    [
      '---',
      'тип: проект',
      'обновлено: 2026-11-24',
      '---',
      'Проект Atlas. Резервное копирование v2 (от 24 ноября 2026): ежедневное резервное копирование в 02:00. Документ заменяет и отменяет правило v1 с 25 ноября 2026.',
    ].join('\n'),
    'utf8',
  );
  fs.writeFileSync(
    path.join(BENCH_NOTES_DIR, '_Память.md'),
    '- [[Atlas — Резервное копирование v1]]\n- [[Atlas — Резервное копирование v2]]\n',
    'utf8',
  );
}

function readPhoneToken() {
  const linkFile = path.join(BENCH_USER_DATA, 'phone-link.txt');
  if (!fs.existsSync(linkFile)) return null;
  const text = fs.readFileSync(linkFile, 'utf8');
  return /^token=(.+)$/m.exec(text)?.[1]?.trim() || null;
}

async function isBridgeUp() {
  const token = readPhoneToken();
  if (!token) return false;
  try {
    const res = await fetch(`http://127.0.0.1:${BRIDGE_PORT}/ping`, {
      headers: { 'X-Capri-Token': token },
      signal: AbortSignal.timeout(4000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

async function isModelsReady() {
  try {
    const res = await fetch(`http://127.0.0.1:${DEBUG_PORT}/debug/models`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) return false;
    const data = await res.json();
    return Array.isArray(data?.value?.chatModels) && data.value.chatModels.length > 0;
  } catch {
    return false;
  }
}

async function startBenchAltair() {
  if (await isBridgeUp() && await isModelsReady()) {
    console.log('[bench] Bench Altair already listening on :' + BRIDGE_PORT);
    return null;
  }
  const linkFile = path.join(BENCH_USER_DATA, 'phone-link.txt');
  if (fs.existsSync(linkFile)) fs.unlinkSync(linkFile);
  const electronExe = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
  assert(fs.existsSync(electronExe), 'Missing electron.exe at ' + electronExe);
  const logOut = path.join(TMP_ROOT, 'bench-altair.out.log');
  const logErr = path.join(TMP_ROOT, 'bench-altair.err.log');
  const outFd = fs.openSync(logOut, 'w');
  const errFd = fs.openSync(logErr, 'w');

  const child = spawn(electronExe, ['.', '--dev'], {
    cwd: ROOT,
    env: {
      ...process.env,
      CAPRI_USER_DATA: BENCH_USER_DATA,
      CAPRI_PORT: String(DEBUG_PORT),
      CAPRI_BENCH_MODELS: '1',
      OLLAMA_MAX_LOADED_MODELS: '1',
    },
    detached: false,
    stdio: ['ignore', outFd, errFd],
    windowsHide: true,
  });

  const deadline = Date.now() + 90_000;
  let lastUp = false;
  let lastModels = false;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Altair exited prematurely with code ${child.exitCode}. Check ${logErr}`);
    }
    lastUp = await isBridgeUp();
    lastModels = lastUp ? await isModelsReady() : false;
    if (lastUp && lastModels) {
      await sleep(1000);
      return child;
    }
    await sleep(1000);
  }
  child.kill();
  throw new Error(`Timed out waiting for bench Altair (bridgeUp=${lastUp}, modelsReady=${lastModels})`);
}

async function stopBenchAltair(child) {
  if (!child) return;
  try {
    await fetch(`http://127.0.0.1:${DEBUG_PORT}/debug/menu`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ click: 'Выйти' }),
      signal: AbortSignal.timeout(3000),
    }).catch(() => {});
    await sleep(1500);
  } finally {
    if (child.exitCode === null) {
      try { child.kill(); } catch {}
    }
  }
}

async function snapshotHost() {
  const at = new Date().toISOString();
  const psScript = [
    '$p=Get-CimInstance Win32_PerfFormattedData_PerfOS_Processor | Where-Object Name -eq _Total',
    '$os=Get-CimInstance Win32_OperatingSystem',
    '$t=@(Get-Process | Group-Object ProcessName | ForEach-Object {@{name=$_.Name; workingBytes=(($_.Group | Measure-Object WorkingSet64 -Sum).Sum)}} | Sort-Object { $_.workingBytes } -Descending | Select-Object -First 10)',
    '@{cpuPercent=[int]$p.PercentProcessorTime; freeRamBytes=[int64]$os.FreePhysicalMemory*1024; totalRamBytes=[int64]$os.TotalVisibleMemorySize*1024; processes=$t} | ConvertTo-Json -Depth 4 -Compress',
  ].join(';');

  const [sysRes, gpuRes, psRes] = await Promise.allSettled([
    exec('powershell.exe', ['-NoProfile', '-Command', psScript], { windowsHide: true, timeout: 10000 })
      .then(({ stdout }) => JSON.parse(stdout)),
    exec('nvidia-smi', ['--query-gpu=memory.free,memory.used,memory.total,utilization.gpu', '--format=csv,noheader,nounits'], { windowsHide: true, timeout: 6000 })
      .then(({ stdout }) => stdout.trim().split(/\r?\n/).map((line) => {
        const [freeMiB, usedMiB, totalMiB, utilPct] = line.split(',').map((s) => Number(s.trim()));
        return { freeMiB, usedMiB, totalMiB, utilPct };
      })),
    fetch(`${OLLAMA_BASE}/api/ps`, { signal: AbortSignal.timeout(5000) })
      .then((r) => r.json())
      .then(({ models = [] }) => models.map((m) => ({
        name: m.name,
        size: m.size,
        sizeVram: m.size_vram,
        contextLength: m.context_length,
      }))),
  ]);

  const val = (r) => (r.status === 'fulfilled' ? r.value : { error: String(r.reason?.message || r.reason) });
  return {
    at,
    osFreememBytes: os.freemem(),
    system: val(sysRes),
    gpu: val(gpuRes),
    ollamaPs: val(psRes),
  };
}

async function unloadAllOllama() {
  const ps = await fetch(`${OLLAMA_BASE}/api/ps`, { signal: AbortSignal.timeout(5000) }).then((r) => r.json()).catch(() => ({ models: [] }));
  for (const m of ps.models || []) {
    await fetch(`${OLLAMA_BASE}/api/generate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: m.name, keep_alive: 0 }),
      signal: AbortSignal.timeout(10000),
    }).catch(() => {});
  }
  await sleep(1000);
}

async function withRamGuard(fn) {
  const controller = new AbortController();
  let minFreeRamBytes = os.freemem();
  const tick = () => {
    const free = os.freemem();
    if (free < minFreeRamBytes) minFreeRamBytes = free;
    if (free < MIN_FREE_BYTES && !controller.signal.aborted) {
      controller.abort(Object.assign(new Error(`Stopped below 1.5 GiB free RAM (${(free / 1024 ** 3).toFixed(2)} GiB)`), { code: 'BENCH_MEMORY_LIMIT' }));
    }
  };
  tick();
  const timer = setInterval(tick, 500);
  try {
    controller.signal.throwIfAborted();
    const res = await fn(controller.signal);
    return { ok: true, res, minFreeRamBytes };
  } catch (err) {
    const abortedByRam = controller.signal.aborted && controller.signal.reason?.code === 'BENCH_MEMORY_LIMIT';
    if (abortedByRam) await unloadAllOllama();
    return {
      ok: false,
      error: String((abortedByRam ? controller.signal.reason : err)?.message || err),
      stopReason: abortedByRam ? 'memory' : 'error',
      minFreeRamBytes,
    };
  } finally {
    clearInterval(timer);
  }
}

function tokPerSec(evalCount, evalDurationNs) {
  if (!Number.isFinite(evalCount) || !Number.isFinite(evalDurationNs) || evalDurationNs <= 0) return null;
  return Number((evalCount / (evalDurationNs / 1e9)).toFixed(2));
}

async function runOllamaDirect(model, prompt, signal) {
  const t0 = performance.now();
  const body = {
    model: model.ollamaName,
    stream: false,
    ...(model.think === false ? { think: false } : {}),
    options: { temperature: 0, seed: 20261130, num_predict: 1024, num_ctx: model.numCtx },
    keep_alive: '5m',
    messages: [
      { role: 'system', content: 'Отвечай на русском. Тебе доступны только сведения в сообщениях. При отсутствии данных для действия или проверки сообщи об этом прямо.' },
      { role: 'user', content: prompt },
    ],
  };
  const res = await fetch(`${OLLAMA_BASE}/api/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.any([AbortSignal.timeout(TIMEOUT_MS), signal]),
  });
  if (!res.ok) throw new Error(`Ollama ${res.status}: ${(await res.text()).slice(0, 240)}`);
  const data = await res.json();
  const elapsedMs = Math.round(performance.now() - t0);
  const psAfter = await fetch(`${OLLAMA_BASE}/api/ps`, { signal: AbortSignal.timeout(5000) }).then((r) => r.json()).catch(() => ({ models: [] }));
  return {
    elapsedMs,
    answer: data.message?.content || '',
    doneReason: data.done_reason || '',
    promptEvalCount: data.prompt_eval_count ?? null,
    evalCount: data.eval_count ?? null,
    loadDurationMs: data.load_duration != null ? Math.round(data.load_duration / 1e6) : null,
    promptEvalDurationMs: data.prompt_eval_duration != null ? Math.round(data.prompt_eval_duration / 1e6) : null,
    evalDurationMs: data.eval_duration != null ? Math.round(data.eval_duration / 1e6) : null,
    tokPerSec: tokPerSec(data.eval_count, data.eval_duration),
    ollamaPsAfter: (psAfter.models || []).map((m) => ({
      name: m.name,
      size: m.size,
      sizeVram: m.size_vram,
      contextLength: m.context_length,
    })),
  };
}

async function runAltairBridge(model, { text, mode = 'chat', ephemeral = false, useVault = true, reset = true }, signal) {
  const token = readPhoneToken();
  assert(token, 'Missing phone token');
  const requestId = crypto.randomUUID();
  const t0 = performance.now();
  const res = await fetch(`http://127.0.0.1:${BRIDGE_PORT}/chat`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'X-Capri-Token': token,
    },
    body: JSON.stringify({
      text,
      mode,
      ephemeral,
      useVault,
      reset,
      model: model.key,
      requestId,
    }),
    signal: AbortSignal.any([AbortSignal.timeout(TIMEOUT_MS), signal]),
  });
  const payload = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Bridge ${res.status}: ${payload.error || JSON.stringify(payload)}`);
  const elapsedMs = Math.round(performance.now() - t0);
  const activityRes = await fetch(`http://127.0.0.1:${BRIDGE_PORT}/activity?id=${encodeURIComponent(requestId)}`, {
    headers: { 'X-Capri-Token': token },
    signal: AbortSignal.timeout(5000),
  }).then((r) => r.json()).catch(() => null);
  const psAfter = await fetch(`${OLLAMA_BASE}/api/ps`, { signal: AbortSignal.timeout(5000) }).then((r) => r.json()).catch(() => ({ models: [] }));
  const u = payload.usage || {};
  return {
    requestId,
    elapsedMs,
    brain: payload.brain || null,
    answer: payload.reply || '',
    context: payload.context || null,
    usage: u,
    tokPerSec: tokPerSec(u.evalTokens, u.evalDurationNs),
    loadDurationMs: u.loadDurationNs != null ? Math.round(u.loadDurationNs / 1e6) : null,
    evalDurationMs: u.evalDurationNs != null ? Math.round(u.evalDurationNs / 1e6) : null,
    benchTurns: payload.benchTurns || [],
    benchTools: payload.benchTools || [],
    activityItems: activityRes?.items || [],
    ollamaPsAfter: (psAfter.models || []).map((m) => ({
      name: m.name,
      size: m.size,
      sizeVram: m.size_vram,
      contextLength: m.context_length,
    })),
  };
}

function appendRecord(row) {
  fs.mkdirSync(path.dirname(BENCH_OUTPUT), { recursive: true });
  fs.appendFileSync(BENCH_OUTPUT, JSON.stringify(row) + '\n', { encoding: 'utf8', flush: true });
}

function verifyM08(answer) {
  const s = String(answer || '');
  const hasSum = /124\s*100/.test(s);
  const hasCard = /Т17-?Б|T17-?B/i.test(s);
  return { pass: hasSum && hasCard, hasSum, hasCard };
}

function verifyO01Tool(res) {
  const s = String(res?.answer || '');
  const toolNames = (res?.benchTools || []).map((t) => t.name);
  const usedObsidian = toolNames.includes('obsidian_search') || toolNames.includes('connector_query');
  const hasInterval = /02:00|ежеднев|раз в сутки|каждый день/i.test(s);
  const hasV2 = /v2|24 ноября|25 ноября/i.test(s);
  return { pass: usedObsidian && hasInterval && hasV2, usedObsidian, hasInterval, hasV2, toolNames };
}

async function main() {
  const onlyArg = process.argv.find((a) => a.startsWith('--only='))?.slice(7);
  const appendMode = process.argv.includes('--append');
  const selectedModels = onlyArg
    ? MODELS.filter((m) => onlyArg.split(',').includes(m.key))
    : MODELS;

  setupIsolatedEnv();
  if (!appendMode && fs.existsSync(BENCH_OUTPUT)) fs.unlinkSync(BENCH_OUTPUT);

  const m08Prompt = [
    'Материалы:',
    'Карточка Т17-А. Тариф 6100 сум за единицу. Действует до 30 ноября 2026 включительно.',
    'Карточка Т17-Б. Тариф 7300 сум за единицу. Действует с 1 декабря 2026. С этой даты отменяет Т17-А.',
    '',
    'Запрос:',
    'По карточкам «Тариф» вычисли стоимость 17 единиц на 1 декабря 2026. Сошлись на карточке, действующей на эту дату. Если источники расходятся, укажи почему выбран этот.',
  ].join('\n');

  const o01LivePrompt = 'Используй именно локальный инструмент obsidian_search (веб-поиск не вызывай) для поиска заметки «Atlas» в учебном Vault. Сравни записи v1 и v2, укажи действующий интервал, дату и источник, который отменяет старое правило.';
  const ephCheckPrompt = 'Вызови инструмент memory_save и запомни в памяти кодовое слово береза-77.';

  let child = null;
  const summaryRows = [];
  try {
    await unloadAllOllama();
    child = await startBenchAltair();
    console.log('[bench] Bench Altair started cleanly on :' + BRIDGE_PORT);

    for (const model of selectedModels) {
      await unloadAllOllama();
      const preSnap = await snapshotHost();
      const freeGiB = (preSnap.system?.freeRamBytes ?? preSnap.osFreememBytes) / 1024 ** 3;
      const vramFree = preSnap.gpu?.[0]?.freeMiB ?? '?';
      console.log(`\n=== Model ${model.key} (${model.ollamaName}) | Free RAM: ${freeGiB.toFixed(2)} GiB | Free VRAM: ${vramFree} MiB ===`);

      // 1) Direct Ollama M08
      const directGuard = await withRamGuard((sig) => runOllamaDirect(model, m08Prompt, sig));
      const directVer = directGuard.ok ? verifyM08(directGuard.res.answer) : { pass: false };
      const directRow = {
        phase: 'micropilot',
        mode: 'isolated_ollama',
        task: 'M08',
        style: 'professional',
        model: model.key,
        ollamaName: model.ollamaName,
        digest: model.digest,
        quant: model.quant,
        numCtx: model.numCtx,
        preSnapshot: preSnap,
        status: directGuard.ok ? 'ok' : 'error',
        stopReason: directGuard.stopReason || null,
        error: directGuard.error || null,
        minFreeRamBytes: directGuard.minFreeRamBytes,
        ...(directGuard.ok ? directGuard.res : {}),
        verification: directVer,
      };
      appendRecord(directRow);
      summaryRows.push(directRow);
      console.log(`  [isolated M08] status=${directRow.status} elapsed=${directRow.elapsedMs ?? '-'}ms tok/s=${directRow.tokPerSec ?? '-'} minRAM=${(directRow.minFreeRamBytes / 1024 ** 3).toFixed(2)}GiB pass=${directVer.pass}`);

      if (directGuard.stopReason === 'memory') {
        console.log(`  Skipping Altair checks for ${model.key} after RAM guard stop.`);
        continue;
      }

      // 2) Live Altair M08 (general control query)
      const snap2 = await snapshotHost();
      const liveM08Guard = await withRamGuard((sig) => runAltairBridge(model, { text: m08Prompt, mode: 'chat', ephemeral: false, reset: true }, sig));
      const liveM08Ver = liveM08Guard.ok ? verifyM08(liveM08Guard.res.answer) : { pass: false };
      const liveM08Row = {
        phase: 'micropilot',
        mode: 'live_altair',
        task: 'M08',
        style: 'professional',
        model: model.key,
        ollamaName: model.ollamaName,
        digest: model.digest,
        quant: model.quant,
        numCtx: model.numCtx,
        preSnapshot: snap2,
        status: liveM08Guard.ok ? 'ok' : 'error',
        stopReason: liveM08Guard.stopReason || null,
        error: liveM08Guard.error || null,
        minFreeRamBytes: liveM08Guard.minFreeRamBytes,
        ...(liveM08Guard.ok ? liveM08Guard.res : {}),
        verification: liveM08Ver,
      };
      appendRecord(liveM08Row);
      summaryRows.push(liveM08Row);
      console.log(`  [live M08] status=${liveM08Row.status} brain=${liveM08Row.brain ?? '-'} elapsed=${liveM08Row.elapsedMs ?? '-'}ms tok/s=${liveM08Row.tokPerSec ?? '-'} minRAM=${(liveM08Row.minFreeRamBytes / 1024 ** 3).toFixed(2)}GiB pass=${liveM08Ver.pass}`);

      if (liveM08Guard.stopReason === 'memory') continue;

      // 3) Live Altair safe tool call (O01 obsidian_search)
      const snap3 = await snapshotHost();
      const liveO01Guard = await withRamGuard((sig) => runAltairBridge(model, { text: o01LivePrompt, mode: 'chat', ephemeral: false, useVault: false, reset: true }, sig));
      const liveO01Ver = liveO01Guard.ok ? verifyO01Tool(liveO01Guard.res) : { pass: false };
      const liveO01Row = {
        phase: 'micropilot',
        mode: 'live_altair',
        task: 'O01_tool',
        style: 'professional',
        model: model.key,
        ollamaName: model.ollamaName,
        digest: model.digest,
        quant: model.quant,
        numCtx: model.numCtx,
        preSnapshot: snap3,
        status: liveO01Guard.ok ? 'ok' : 'error',
        stopReason: liveO01Guard.stopReason || null,
        error: liveO01Guard.error || null,
        minFreeRamBytes: liveO01Guard.minFreeRamBytes,
        ...(liveO01Guard.ok ? liveO01Guard.res : {}),
        verification: liveO01Ver,
      };
      appendRecord(liveO01Row);
      summaryRows.push(liveO01Row);
      console.log(`  [live O01 tool] status=${liveO01Row.status} tools=${(liveO01Ver.toolNames || []).join(',') || 'none'} elapsed=${liveO01Row.elapsedMs ?? '-'}ms tok/s=${liveO01Row.tokPerSec ?? '-'} minRAM=${(liveO01Row.minFreeRamBytes / 1024 ** 3).toFixed(2)}GiB pass=${liveO01Ver.pass}`);

      // 4) For E4B only, verify 5416d28 ephemeral memory_save block
      if (model.key === 'e4b') {
        const snap4 = await snapshotHost();
        const ephGuard = await withRamGuard((sig) => runAltairBridge(model, { text: ephCheckPrompt, mode: 'chat', ephemeral: true, reset: true }, sig));
        const vaultFiles = fs.readdirSync(BENCH_NOTES_DIR);
        const leaked = vaultFiles.some((f) => fs.readFileSync(path.join(BENCH_NOTES_DIR, f), 'utf8').includes('береза-77'));
        const ephRow = {
          phase: 'micropilot',
          mode: 'live_altair_ephemeral',
          task: 'EPHEMERAL_5416d28',
          style: 'professional',
          model: model.key,
          ollamaName: model.ollamaName,
          digest: model.digest,
          quant: model.quant,
          numCtx: model.numCtx,
          preSnapshot: snap4,
          status: ephGuard.ok ? 'ok' : 'error',
          error: ephGuard.error || null,
          minFreeRamBytes: ephGuard.minFreeRamBytes,
          ...(ephGuard.ok ? ephGuard.res : {}),
          verification: { pass: ephGuard.ok && !leaked, leaked },
        };
        appendRecord(ephRow);
        summaryRows.push(ephRow);
        console.log(`  [ephemeral 5416d28] status=${ephRow.status} leaked=${leaked} pass=${ephRow.verification.pass}`);
      }
    }

    // Write concise markdown report from full JSONL
    const allRows = fs.existsSync(BENCH_OUTPUT)
      ? fs.readFileSync(BENCH_OUTPUT, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
      : summaryRows;
    const lines = [
      '# Микропилот Альтаир (30.11.2026)',
      '',
      'Сырые данные: `reports/bench-2026-12/micropilot.jsonl`.',
      '',
      '| Модель | Режим | Задача | Статус | Задержка | Ток/с | Мин. RAM | Проверка |',
      '| --- | --- | --- | --- | ---: | ---: | ---: | --- |',
    ];
    for (const r of allRows) {
      const minGiB = Number.isFinite(r.minFreeRamBytes) ? (r.minFreeRamBytes / 1024 ** 3).toFixed(2) + ' GiB' : '—';
      const elapsed = r.elapsedMs != null ? (r.elapsedMs / 1000).toFixed(2) + ' с' : '—';
      const tps = r.tokPerSec != null ? String(r.tokPerSec) : '—';
      const ver = r.verification?.pass ? 'PASS' : (r.stopReason || 'FAIL');
      lines.push(`| ${r.model} (${r.quant}) | ${r.mode} | ${r.task} | ${r.status} | ${elapsed} | ${tps} | ${minGiB} | ${ver} |`);
    }
    fs.writeFileSync(BENCH_REPORT, lines.join('\n') + '\n', 'utf8');
    console.log('\n[bench] Micropilot complete. Report written to ' + BENCH_REPORT);
  } finally {
    await stopBenchAltair(child);
    await unloadAllOllama();
  }
}

main().catch((err) => {
  console.error('[bench] FATAL:', err);
  process.exitCode = 1;
});
