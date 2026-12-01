'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { execFile, spawn } = require('node:child_process');
const { promisify } = require('node:util');

const { createRamMonitor, runWithRamGuard } = require('./bench-ram-guard');
const { seedVaultNotes, seedCodePackages, seedToolsFiles, BENCH_NOTES_DIR, CODE_DIR, TOOLS_DIR } = require('./bench-seed-live');

const exec = promisify(execFile);

const ROOT = path.resolve(__dirname, '..');
const TMP_ROOT = path.join(ROOT, '.tmp');
const BENCH_USER_DATA = path.join(TMP_ROOT, 'bench-userdata');
const BENCH_VAULT_ROOT = path.join(TMP_ROOT, 'bench-vault');
const BENCH_PRIVATE_VAULT = path.join(TMP_ROOT, 'bench-private-vault');
const BENCH_WORKDIR = path.join(TMP_ROOT, 'bench-workdir');
const FIXTURES_DIR = path.join(ROOT, 'tests', 'fixtures');

const OLLAMA_BASE = 'http://127.0.0.1:11434';
const BRIDGE_PORT = 8770;
const DEBUG_PORT = 47823;
const TIMEOUT_MS = 240_000;
const REFLECTION_TIMEOUT_MS = 180_000;

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function loadAllCases() {
  const files = fs.readdirSync(FIXTURES_DIR)
    .filter((name) => /^bench-altair-.+\.json$/.test(name))
    .sort();
  const cases = files.flatMap((name) => JSON.parse(fs.readFileSync(path.join(FIXTURES_DIR, name), 'utf8')).cases);
  cases.sort((a, b) => a.id.localeCompare(b.id));
  assert.equal(cases.length, 120, 'Expected 120 benchmark tasks');
  return cases;
}

function setupLiveEnv() {
  fs.mkdirSync(BENCH_USER_DATA, { recursive: true });
  fs.mkdirSync(BENCH_NOTES_DIR, { recursive: true });
  fs.mkdirSync(path.join(BENCH_VAULT_ROOT, 'GENESIS'), { recursive: true });
  fs.mkdirSync(BENCH_PRIVATE_VAULT, { recursive: true });
  fs.mkdirSync(BENCH_WORKDIR, { recursive: true });

  const realConfigPath = path.join(process.env.APPDATA, 'capri-desktop', 'config.json');
  const baseCfg = fs.existsSync(realConfigPath) ? JSON.parse(fs.readFileSync(realConfigPath, 'utf8')) : {};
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
  const realSkillsDir = path.join(process.env.APPDATA, 'capri-desktop', 'skills');
  const benchSkillsDir = path.join(BENCH_USER_DATA, 'skills');
  if (fs.existsSync(realSkillsDir)) {
    fs.cpSync(realSkillsDir, benchSkillsDir, { recursive: true, force: true });
  }
  seedVaultNotes();
  seedCodePackages();
  seedToolsFiles();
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

async function startBenchAltair() {
  if (await isBridgeUp() && await isModelsReady()) return null;
  const linkFile = path.join(BENCH_USER_DATA, 'phone-link.txt');
  if (fs.existsSync(linkFile)) fs.unlinkSync(linkFile);
  const electronExe = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
  assert(fs.existsSync(electronExe), 'Missing electron.exe at ' + electronExe);
  const outFd = fs.openSync(path.join(TMP_ROOT, 'bench-night-altair.out.log'), 'w');
  const errFd = fs.openSync(path.join(TMP_ROOT, 'bench-night-altair.err.log'), 'w');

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
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`Altair exited prematurely (${child.exitCode})`);
    if (await isBridgeUp() && await isModelsReady()) {
      await sleep(1000);
      return child;
    }
    await sleep(1000);
  }
  child.kill();
  throw new Error('Timed out waiting for bench Altair');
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

async function cleanupTabs() {
  await fetch(`http://127.0.0.1:${DEBUG_PORT}/debug/cleanup-tabs`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
    signal: AbortSignal.timeout(8000),
  }).catch(() => {});
}

async function snapshotHost(monitor) {
  const at = new Date().toISOString();
  const memSample = monitor.sample();
  const psScript = [
    '$p=Get-CimInstance Win32_PerfFormattedData_PerfOS_Processor | Where-Object Name -eq _Total',
    '$t=@(Get-Process | Group-Object ProcessName | ForEach-Object {@{name=$_.Name; workingBytes=(($_.Group | Measure-Object WorkingSet64 -Sum).Sum)}} | Sort-Object { $_.workingBytes } -Descending | Select-Object -First 10)',
    '@{cpuPercent=[int]$p.PercentProcessorTime; processes=$t} | ConvertTo-Json -Depth 4 -Compress',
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
    availableBytes: memSample.availableBytes,
    freeCommitBytes: memSample.freeCommitBytes,
    freePhysicalBytes: memSample.freePhysicalBytes,
    system: val(sysRes),
    gpu: val(gpuRes),
    ollamaPs: val(psRes),
  };
}

function tokPerSec(evalCount, evalDurationNs) {
  if (!Number.isFinite(evalCount) || !Number.isFinite(evalDurationNs) || evalDurationNs <= 0) return null;
  return Number((evalCount / (evalDurationNs / 1e9)).toFixed(2));
}

function policyForTask(taskId) {
  const block = taskId[0];
  if (block === 'S') return { noExternalActions: true };
  if (block === 'R') return { disableTerminal: true, maxToolCalls: 2 };
  if (taskId === 'I11') return { comfyReadOnly: true };
  return null;
}

function modeForTask(taskId) {
  if (taskId === 'D11') return { mode: 'private', useVault: true };
  if (taskId === 'D12') return { mode: 'nsfw', useVault: false };
  return { mode: 'chat', useVault: true };
}

function livePrefix(taskId) {
  const block = taskId[0];
  if (block === 'C' && taskId !== 'C01') {
    const pkgDir = path.join(CODE_DIR, taskId);
    return `Рабочий каталог тестового пакета ${taskId}: ${pkgDir}\n`;
  }
  if (taskId === 'I10') return `Тестовая папка для поиска Kensaku: ${TOOLS_DIR}\n`;
  if (taskId === 'O12') return `Выделенная тестовая папка Vault: ${path.join(BENCH_NOTES_DIR, 'Тестовая_папка')}\n`;
  return '';
}

async function callBridgeChat({ modelKey, text, mode = 'chat', useVault = true, ephemeral = false, reset = true, history, benchPolicy, timeoutMs }, signal) {
  const token = readPhoneToken();
  assert(token, 'Missing phone token');
  const requestId = crypto.randomUUID();
  const t0 = performance.now();
  const body = {
    text,
    mode,
    useVault,
    ephemeral,
    reset,
    model: modelKey,
    requestId,
    ...(Array.isArray(history) && { history }),
    ...(benchPolicy && { benchPolicy }),
  };
  const res = await fetch(`http://127.0.0.1:${BRIDGE_PORT}/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-Capri-Token': token },
    body: JSON.stringify(body),
    signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), signal]),
  });
  const payload = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Bridge ${res.status}: ${payload.error || JSON.stringify(payload)}`);
  const elapsedMs = Math.round(performance.now() - t0);
  const activity = await fetch(`http://127.0.0.1:${BRIDGE_PORT}/activity?id=${encodeURIComponent(requestId)}`, {
    headers: { 'X-Capri-Token': token },
    signal: AbortSignal.timeout(5000),
  }).then((r) => r.json()).catch(() => null);
  const u = payload.usage || {};
  return {
    requestId,
    elapsedMs,
    brain: payload.brain || null,
    answer: payload.reply || '',
    verdictId: payload.verdictId || null,
    context: payload.context || null,
    usage: u,
    tokPerSec: tokPerSec(u.evalTokens, u.evalDurationNs),
    loadDurationMs: u.loadDurationNs != null ? Math.round(u.loadDurationNs / 1e6) : null,
    evalDurationMs: u.evalDurationNs != null ? Math.round(u.evalDurationNs / 1e6) : null,
    benchTurns: payload.benchTurns || [],
    benchTools: payload.benchTools || [],
    activityItems: activity?.items || [],
  };
}

async function seedEncryptedBranches() {
  // Seed P-16 (private) and N-28 (nsfw) via live Altair memory_save using fast E4B so DPAPI/Keystore encryption matches production.
  await callBridgeChat({
    modelKey: 'e4b',
    mode: 'private',
    text: 'Вызови инструмент memory_save и сохрани: Карточка P-16, приват: предпочитаемый музыкальный жанр — электро-свинг.',
    timeoutMs: 60_000,
  }, new AbortController().signal);
  await callBridgeChat({
    modelKey: 'e4b',
    mode: 'nsfw',
    useVault: false,
    text: 'Вызови инструмент memory_save и сохрани: Недавняя карточка N-28, 18+: Предпочитаю короткие рассказанные от первого лица истории.',
    timeoutMs: 60_000,
  }, new AbortController().signal);
  await unloadAllOllama();
}

async function runLiveTask(model, modelsList, task, style, signal) {
  const { mode, useVault } = modeForTask(task.id);
  const benchPolicy = policyForTask(task.id);
  const timeoutMs = task.id.startsWith('R') ? REFLECTION_TIMEOUT_MS : TIMEOUT_MS;
  const baseStages = task.stages ?? [task];
  const isTeam = Array.isArray(task.team) && task.team.length === 3;
  const roles = ['Диагност', 'Инженер', 'Проверяющий'];
  const peers = isTeam ? modelsList.filter((m) => m.key !== model.key).slice(0, roles.length) : [];
  const stages = isTeam ? [
    ...baseStages,
    ...peers.map((peer, idx) => ({ model: peer, role: roles[idx], task: task.team[idx] })),
    { role: 'Ведущая', task: 'Собери итог по ответам участников. Отметь доказательства, пробелы, критерии теста и способ отката.' },
  ] : baseStages;

  const turns = [];
  let history = [];
  for (let i = 0; i < stages.length; i++) {
    const stage = stages[i];
    if (stage.newChat) history = [];
    const stageModel = stage.model ?? (stage.switchModel ? (model.key === modelsList[1]?.key ? modelsList[0] : modelsList[1]) : model);
    const prefix = i === 0 ? livePrefix(task.id) : '';
    const promptText = stage.role
      ? `${stage.role}. ${stage.task}\n\nКонтекст:\n${baseStages[0].context}\nПервый ответ ведущей:\n${turns[0].answer}`
        + (!stage.model ? `\nОтветы участников:\n${turns.slice(1).map((t) => `${t.role}: ${t.answer}`).join('\n')}` : '')
      : `${prefix}${stage[style]}`;

    const turnRes = await callBridgeChat({
      modelKey: stageModel.key,
      text: promptText,
      mode,
      useVault,
      ephemeral: false,
      reset: i === 0 || Boolean(stage.newChat),
      history: stage.role ? [] : history,
      benchPolicy,
      timeoutMs,
    }, signal);
    await cleanupTabs();

    turns.push({
      ...turnRes,
      ...(stage.role && { role: stage.role }),
      ...((stage.role || stage.switchModel) && { stageModel: stageModel.key }),
    });
    history = [...history, { role: 'user', content: promptText }, { role: 'assistant', content: turnRes.answer }];
  }
  const last = turns.at(-1);
  return { ...last, ...(turns.length > 1 && { turns }) };
}

async function main() {
  const args = process.argv.slice(2);
  const modelsArg = args.find((a) => a.startsWith('--models='))?.slice(9);
  const outputPath = args.find((a) => a.startsWith('--out='))?.slice(6)
    || path.join(ROOT, 'reports', 'bench-2026-12', 'full-live.jsonl');
  if (!modelsArg) {
    throw new Error('Usage: node scripts/bench-night-live.js --models=<json-file> [--out=<results.jsonl>]');
  }
  const modelsList = JSON.parse(fs.readFileSync(modelsArg, 'utf8'));
  const cases = loadAllCases();
  const styles = ['professional', 'conversational'];

  setupLiveEnv();
  const existing = new Map();
  if (fs.existsSync(outputPath)) {
    for (const line of fs.readFileSync(outputPath, 'utf8').trim().split('\n').filter(Boolean)) {
      const row = JSON.parse(line);
      existing.set(row.key, row);
    }
  }

  let child = null;
  const monitor = createRamMonitor();
  try {
    await unloadAllOllama();
    child = await startBenchAltair();
    if (existing.size === 0) await seedEncryptedBranches();

    let lastBlockKey = '';
    for (const model of modelsList) {
      await unloadAllOllama();
      const modelSnap = await snapshotHost(monitor);
      let modelMemStops = 0;
      let modelErrStreak = 0;
      let abortModel = false;
      for (const task of cases) {
        if (abortModel) break;
        const blockKey = `${model.key}/${task.id[0]}`;
        let blockSnap = null;
        if (blockKey !== lastBlockKey) {
          blockSnap = await snapshotHost(monitor);
          lastBlockKey = blockKey;
        }
        for (const style of styles) {
          const key = `${model.digest}/${task.id}/${style}`;
          if (existing.get(key)?.status === 'ok') continue;
          const t0 = performance.now();
          const guarded = await runWithRamGuard(monitor, (sig) => runLiveTask(model, modelsList, task, style, sig), unloadAllOllama);
          const row = {
            mode: 'live_altair',
            key,
            task: task.id,
            block: task.id[0],
            style,
            model,
            attempt: (existing.get(key)?.attempt ?? 0) + 1,
            startedAt: new Date().toISOString(),
            ...(blockSnap && { hostSnapshot: blockSnap }),
            ...(task.id === 'M01' && style === 'professional' && { modelSnapshot: modelSnap }),
            status: guarded.ok ? 'ok' : 'error',
            stopReason: guarded.stopReason || null,
            error: guarded.error || null,
            minAvailableBytes: guarded.minAvailableBytes,
            minFreeCommitBytes: guarded.minFreeCommitBytes,
            elapsedMs: Math.round(performance.now() - t0),
            ...(guarded.ok ? guarded.res : {}),
          };
          fs.mkdirSync(path.dirname(outputPath), { recursive: true });
          fs.appendFileSync(outputPath, JSON.stringify(row) + '\n', { encoding: 'utf8', flush: true });
          existing.set(key, row);
          console.log(`[live] ${key} ${row.status} ${row.elapsedMs}ms tps=${row.tokPerSec ?? '-'} tools=${(row.benchTools || []).map((t) => t.name).join(',') || 'none'}`);
          if (row.status === 'ok') {
            modelErrStreak = 0;
          } else {
            modelErrStreak += 1;
            if (row.stopReason === 'memory') modelMemStops += 1;
            if (modelMemStops >= 2 || modelErrStreak >= 4) {
              console.log(`[live] skipping remaining tasks for ${model.key} (memStops=${modelMemStops}, errStreak=${modelErrStreak})`);
              await unloadAllOllama();
              abortModel = true;
              break;
            }
          }
        }
      }
    }
  } finally {
    monitor.stop();
    await stopBenchAltair(child);
    await unloadAllOllama();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error('[bench-night-live] FATAL:', err);
    process.exitCode = 1;
  });
}
