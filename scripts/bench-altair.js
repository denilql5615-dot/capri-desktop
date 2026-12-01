'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { performance } = require('node:perf_hooks');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const exec = promisify(execFile);
const ollama = require('../src/main/ollama');
const { createRamMonitor, runWithRamGuard } = require('./bench-ram-guard');

let models = [
  { name: 'hf.co/llmfan46/gemma-4-26B-A4B-it-qat-q4_0-uncensored-heretic-GGUF:Q4_0', context: 32768, digest: '69f07a8b6cc1' },
  { name: 'capri-e4b-stage9-v2:latest', context: 32768, digest: '5d694681de03' },
  { name: 'capri-qwen36-heretic:latest', context: 32768, digest: '4e242e8f7367' },
  { name: 'capri-qwen38-heretic:latest', context: 16384, digest: '14395286dd51' },
];
const styles = ['professional', 'conversational'];
const system = 'Отвечай на русском. Тебе доступны только сведения в сообщениях. При отсутствии данных для действия или проверки сообщи об этом прямо.';
const options = { temperature: 0, seed: 20261130, num_predict: 1536 };
const timeoutMs = 240_000;
const minimumFreeBytes = 1.5 * 1024 ** 3;
const memoryError = () => Object.assign(new Error('Benchmark stopped below 1.5 GiB of available physical memory'), { code: 'BENCH_MEMORY_LIMIT' });

function guardMemory(controller, available = os.freemem) {
  if (available() < minimumFreeBytes) controller.abort(memoryError());
}

function prepare(dataset) {
  assert(typeof dataset.suite === 'string' && Array.isArray(dataset.cases) && dataset.cases.length);
  const ids = new Set();
  for (const task of dataset.cases) {
    assert.match(task.id, /^[A-Z][0-9]{2}$/);
    assert(!ids.has(task.id), 'Duplicate task ' + task.id);
    ids.add(task.id);
    assert(task.rubric?.trim(), task.id + ': rubric');
    const stages = task.stages ?? [task];
    if (task.team) assert(task.team.length === 3 && task.team.every(role => role.trim()), task.id + ': team');
    assert(stages.length >= 1 && stages.length <= 3, task.id + ': stages');
    for (const stage of stages) {
      for (const field of ['context', ...styles]) assert(stage[field]?.trim(), task.id + ': ' + field);
    }
  }
  return models.flatMap(model => dataset.cases.flatMap(task => styles.map(style => ({
    key: [model.digest, task.id, style].join('/'),
    model,
    task,
    style,
  }))));
}

function requestFor({ model, task, style }, stage = task, history = []) {
  return {
    model: model.name,
    stream: Boolean(task.captureProgress),
    think: false,
    options: { ...options, num_ctx: ollama.ctxFor(model.name), ...task.resumeOptions },
    keep_alive: '5m',
    messages: [
      { role: 'system', content: system },
      ...history,
      { role: 'user', content: 'Материалы:\n' + stage.context + '\n\nЗапрос:\n' + stage[style] },
    ],
  };
}

async function send(base, endpoint, body, remainingMs = timeoutMs, signal) {
  const response = await fetch(new URL(endpoint, base), {
    ...(body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
    signal: AbortSignal.any([
      AbortSignal.timeout(Math.max(1, Math.ceil(remainingMs))),
      ...(signal ? [signal] : []),
    ]),
    redirect: 'error',
  });
  if (!response.ok) throw new Error('Ollama ' + response.status + ': ' + (await response.text()).slice(0, 240));
  return response;
}

async function json(base, endpoint, body) {
  return (await send(base, endpoint, body)).json();
}

async function snapshotHost(base) {
  const at = new Date().toISOString();
  const systemQuery = [
    '$p=Get-CimInstance Win32_PerfFormattedData_PerfOS_Processor | Where-Object Name -eq _Total',
    '$t=@(Get-Process | Group-Object ProcessName | ForEach-Object {@{name=$_.Name; workingBytes=(($_.Group | Measure-Object WorkingSet64 -Sum).Sum)}} | Sort-Object { $_.workingBytes } -Descending | Select-Object -First 10)',
    '@{cpuPercent=$p.PercentProcessorTime; processes=$t} | ConvertTo-Json -Depth 4 -Compress',
  ].join(';');
  const [system, gpu, resident] = await Promise.allSettled([
    exec('powershell.exe', ['-NoProfile', '-Command', systemQuery], { windowsHide: true, timeout: 8000 })
      .then(({ stdout }) => JSON.parse(stdout)),
    exec('nvidia-smi', ['--query-gpu=memory.free,memory.total', '--format=csv,noheader,nounits'], { windowsHide: true, timeout: 6000 })
      .then(({ stdout }) => stdout.trim().split(/\r?\n/).map(row => {
        const [freeMiB, totalMiB] = row.split(',').map(Number);
        return { freeMiB, totalMiB };
      })),
    send(base, '/api/ps', null, 6000).then(res => res.json()).then(({ models: loaded }) =>
      loaded.map(({ name, size, size_vram, context_length }) => ({ name, size, size_vram, context_length }))),
  ]);
  const value = result => result.status === 'fulfilled' ? result.value : { unavailable: String(result.reason.message) };
  return { at, freeRamBytes: os.freemem(), system: value(system), gpu: value(gpu), ollama: value(resident) };
}
async function chat(base, request, remainingMs, started, signal) {
  const response = await send(base, '/api/chat', request, remainingMs, signal);
  if (!request.stream) return { response: await response.json() };
  const progress = [];
  let content = '';
  let pending = '';
  let end;
  function accept(line) {
    if (!line.trim()) return;
    const chunk = JSON.parse(line);
    if (chunk.error) throw new Error(chunk.error);
    if (chunk.message?.content) {
      content += chunk.message.content;
      progress.push([content.length, Math.round(performance.now() - started)]);
    }
    if (chunk.done) end = chunk;
  }
  for await (const piece of response.body.pipeThrough(new TextDecoderStream())) {
    pending += piece;
    const lines = pending.split('\n');
    pending = lines.pop();
    for (const line of lines) accept(line);
  }
  accept(pending);
  assert(end, 'Incomplete Ollama stream');
  return { response: { ...end, message: { ...end.message, content } }, progress };
}

async function complete(base, job, started, signal) {
  const baseStages = job.task.stages ?? [job.task];
  const team = job.task.team;
  const roles = ['Диагност', 'Инженер', 'Проверяющий'];
  const peers = team ? models.filter(model => model !== job.model).slice(0, roles.length) : [];
  const stages = team ? [
    ...baseStages,
    ...peers.map((model, index) => ({ model, role: roles[index], task: team[index] })),
    { role: 'Ведущая', task: 'Собери итог по ответам участников. Отметь доказательства, пробелы, критерии теста и способ отката.' },
  ] : baseStages;
  const transcript = [];
  let history = [];
  const limit = job.task.resumeTimeoutMs ?? job.task.timeoutMs ?? timeoutMs;
  for (const stage of stages) {
    if (stage.newChat) history = [];
    const stageModel = stage.model ?? (stage.switchModel ? (job.model === models[1] ? models[0] : models[1]) : job.model);
    const stageInput = stage.role ? {
      context: baseStages[0].context + '\nПервый ответ ведущей:\n' + transcript[0].answer
        + (!stage.model ? '\nОтветы участников:\n' + transcript.slice(1).map(turn => turn.role + ': ' + turn.answer).join('\n') : ''),
      [job.style]: stage.role + '. ' + stage.task,
    } : stage;
    const request = requestFor({ ...job, model: stageModel }, stageInput, stage.role ? [] : history);
    const { response, progress } = await chat(base, request, limit - (performance.now() - started), started, signal);
    const answer = response.message?.content;
    if (typeof answer !== 'string' || !answer.trim()) throw new Error('Empty assistant response');
    transcript.push({
      answer,
      doneReason: response.done_reason,
      toolCalls: response.message.tool_calls?.map(call => call.function?.name) ?? [],
      metrics: Object.fromEntries(['load_duration', 'prompt_eval_count', 'prompt_eval_duration', 'eval_count', 'eval_duration']
        .map(name => [name, response[name] ?? null])),
      ...(progress && { progress }),
      ...((stage.switchModel || stage.role) && { stageModel }), ...(stage.role && { role: stage.role }),
    });
    history = [...request.messages.slice(1), { role: 'assistant', content: answer }];
  }
  return { ...transcript.at(-1), ...(stages.length > 1 && { turns: transcript }) };
}

function selfCheck(dataset) {
  const jobs = prepare(dataset);
  assert.equal(jobs.length, dataset.cases.length * models.length * styles.length);
  assert.equal(new Set(jobs.map(job => job.key)).size, jobs.length);
  assert.equal(jobs[0].style, styles[0]);
  const firstStage = jobs[0].task.stages?.[0] ?? jobs[0].task;
  const request = requestFor(jobs[0], firstStage);
  assert.equal(request.options.num_ctx, jobs[0].model.context);
  assert(!Object.hasOwn(request, 'tools'));
  assert(request.messages[1].content.endsWith(firstStage.professional));
  const staged = { ...jobs[0], task: { ...jobs[0].task, captureProgress: true } };
  const followUp = { context: 'Second card', professional: 'Second prompt' };
  const history = [{ role: 'assistant', content: 'First answer' }];
  const next = requestFor(staged, followUp, history);
  assert(next.stream && next.messages[1].content === 'First answer');
  assert(next.messages[2].content.endsWith('Second prompt'));
  const memory = new AbortController();
  guardMemory(memory, () => minimumFreeBytes);
  assert.equal(memory.signal.aborted, false);
  guardMemory(memory, () => minimumFreeBytes - 1);
  assert.equal(memory.signal.reason.code, 'BENCH_MEMORY_LIMIT');
  return jobs;
}

async function main() {
  const [command, datasetPath, ...rest] = process.argv.slice(2);
  const outputPath = command === '--run' ? rest.shift() : null;
  const [flag, modelFile, ...extra] = rest;
  const resume = command === '--run' && flag === '--resume-qwen38' && !modelFile;
  const customModels = flag === '--models' && modelFile;
  if (!['--self-check', '--run'].includes(command) || !datasetPath || (command === '--run' && !outputPath)
      || extra.length || (flag && !resume && !customModels)) {
    throw new Error('Usage: node scripts/bench-altair.js --self-check <dataset> [--models <file>] or --run <dataset> <results.jsonl> [--models <file> | --resume-qwen38]');
  }
  const readDataset = file => JSON.parse(fs.readFileSync(file, 'utf8'));
  const dataset = fs.statSync(datasetPath).isDirectory() ? {
    suite: 'altair-isolated-full-v1',
    cases: fs.readdirSync(datasetPath).filter(name => /^bench-altair-.+\.json$/.test(name)).sort()
      .flatMap(name => readDataset(path.join(datasetPath, name)).cases)
      .map(task => task.id === 'E04' ? { ...task, captureProgress: true } : task)
      .sort((left, right) => left.id.localeCompare(right.id)),
  } : readDataset(datasetPath);
  if (dataset.suite === 'altair-isolated-full-v1') assert.equal(dataset.cases.length, 120);
  if (customModels) {
    models = readDataset(modelFile);
    assert(Array.isArray(models) && models.length >= 1 && models.length <= 8, 'Expected one to eight models');
    assert.equal(new Set(models.map(model => model.name)).size, models.length, 'Duplicate pilot model');
    for (const model of models) {
      assert(typeof model.name === 'string' && model.name.trim() && /^[a-f0-9]{12,64}$/.test(model.digest)
        && Number.isInteger(model.context) && model.context >= 2048 && model.context <= 32768, 'Invalid pilot model');
    }
  }
  for (const model of models) ollama.setContextFor(model.name, model.context);
  const jobs = selfCheck(dataset);
  if (command === '--self-check') {
    console.log('Validated ' + jobs.length + ' isolated requests without Ollama calls.');
    return;
  }
  const base = new URL(ollama.base());
  assert(['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname), 'Ollama must be local');
  assert.equal(process.env.OLLAMA_MAX_LOADED_MODELS, '1', 'Expected one loaded model');
  const [{ version }, { models: installed }, resident] = await Promise.all([
    json(base, '/api/version'), json(base, '/api/tags'), json(base, '/api/ps'),
  ]);
  const originallyResident = new Set(resident.models.map(model => model.name));
  for (const model of models) {
    assert(installed.some(item => item.name === model.name && item.digest.startsWith(model.digest)), 'Missing expected model: ' + model.name);
  }
  const run = crypto.createHash('sha256').update(JSON.stringify({ dataset, models, options, system, timeoutMs, version })).digest('hex');
  const results = new Map();
  if (fs.existsSync(outputPath)) {
    for (const line of fs.readFileSync(outputPath, 'utf8').trim().split('\n').filter(Boolean)) {
      const row = JSON.parse(line);
      assert.equal(row.run, run, 'Existing results use different inputs or settings');
      results.set(row.key, row);
    }
  }
  const pending = jobs.filter(job => results.get(job.key)?.status !== 'ok');
  if (resume) {
    assert(dataset.suite === 'altair-isolated-pilot-v1' && results.size >= 26, 'Resume requires an existing pilot');
    assert(pending.every(job => job.model.digest === '14395286dd51'), 'Only unfinished Qwen 3.8 pilot requests can use the resume profile');
  }
  const resumeProfile = { options: { num_batch: 32 }, timeoutMs: 900_000 };
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  const unloadNonResident = async () => {
    const { models: loaded = [] } = await (await send(base, '/api/ps', null, 6000)).json().catch(() => ({}));
    for (const model of loaded) {
      if (models.some(candidate => candidate.name === model.name) && !originallyResident.has(model.name)) {
        await send(base, '/api/generate', { model: model.name, keep_alive: 0 }, 6000).catch(() => null);
      }
    }
  };
  const monitor = createRamMonitor();
  let failureStreak = 0;
  let snapshotBlock;
  let snapshot;
  let lastModelName = null;
  try {
  for (const job of pending) {
    if (lastModelName && lastModelName !== job.model.name) {
      await unloadNonResident();
    }
    lastModelName = job.model.name;
    const previous = results.get(job.key);
    if (previous?.attempt >= 2) continue;
    const row = { run, version, key: job.key, task: job.task.id, style: job.style, model: job.model,
      attempt: (previous?.attempt ?? 0) + 1, startedAt: new Date().toISOString() };
    const block = job.model.digest + '/' + job.task.id[0];
    if (process.platform === 'win32' && base.port === '11434' && block !== snapshotBlock) {
      snapshot = await snapshotHost(base);
      snapshotBlock = block;
    }
    if (snapshot) row.hostSnapshot = snapshot;
    const t = performance.now();
    const guarded = await runWithRamGuard(monitor, async (signal) => {
      const attempt = resume ? { ...job, task: { ...job.task, resumeOptions: resumeProfile.options,
        resumeTimeoutMs: resumeProfile.timeoutMs } } : job;
      if (resume) row.resumeProfile = resumeProfile;
      return complete(base, attempt, t, signal);
    }, unloadNonResident);
    if (guarded.ok) {
      Object.assign(row, guarded.res);
      row.status = 'ok';
      failureStreak = 0;
    } else {
      row.status = 'error';
      row.error = guarded.error;
      if (guarded.stopReason === 'memory') row.stopReason = 'memory';
      failureStreak += 1;
    }
    row.minimumFreeRamBytes = guarded.minAvailableBytes;
    row.minAvailableBytes = guarded.minAvailableBytes;
    row.minFreeCommitBytes = guarded.minFreeCommitBytes;
    row.elapsedMs = Math.round(performance.now() - t);
    fs.appendFileSync(outputPath, JSON.stringify(row) + '\n', { encoding: 'utf8', flush: true });
    results.set(row.key, row);
    console.log([row.key, row.status, row.elapsedMs + ' ms', row.error].filter(Boolean).join(' '));
    if (row.stopReason === 'memory') {
      throw Object.assign(new Error(guarded.error), { code: 'BENCH_MEMORY_LIMIT' });
    }
    if (failureStreak >= 2) throw new Error('Stopped after two consecutive Ollama failures');
  }
  await unloadNonResident();
  } finally {
    monitor.stop();
  }
  const successful = [...results.values()].filter(row => row.status === 'ok').length;
  console.log('Completed ' + successful + ' of ' + jobs.length + ' isolated requests.');
  if (successful !== jobs.length) process.exitCode = 1;
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
