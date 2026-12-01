'use strict';

const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { promisify } = require('node:util');

const exec = promisify(execFile);
const models = [
  ['hf.co/llmfan46/gemma-4-26B-A4B-it-qat-q4_0-uncensored-heretic-GGUF:Q4_0', '69f07a8b6cc1'],
  ['capri-e4b-stage9-v2:latest', '5d694681de03'],
  ['capri-qwen36-heretic:latest', '4e242e8f7367'],
  ['capri-qwen38-heretic:latest', '14395286dd51'],
].map(([name, digest]) => ({ name, digest }));

test('isolated runner keeps staged and streamed turns, resumes a completed dataset, and omits tools', async t => {
  const requests = [];
  const server = http.createServer(async (request, response) => {
    if (request.url === '/api/version') return response.end(JSON.stringify({ version: 'test' }));
    if (request.url === '/api/tags') return response.end(JSON.stringify({ models }));
    if (request.url === '/api/ps') return response.end(JSON.stringify({ models: [] }));
    if (request.url !== '/api/chat') {
      response.statusCode = 404;
      return response.end();
    }
    let raw = '';
    for await (const chunk of request) raw += chunk;
    const payload = JSON.parse(raw);
    requests.push(payload);
    const message = { content: 'Проверено' };
    if (payload.stream) {
      response.write(JSON.stringify({ message, done: false }) + '\n');
      return response.end(JSON.stringify({ message: { content: '.' }, done: true, done_reason: 'stop' }) + '\n');
    }
    response.end(JSON.stringify({ message, done: true, done_reason: 'stop' }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));

  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'altair-bench-test-'));
  const input = path.join(directory, 'input.json');
  const output = path.join(directory, 'output.jsonl');
  const subset = path.join(directory, 'models.json');
  const subsetOutput = path.join(directory, 'subset.jsonl');
  t.after(async () => {
    await Promise.all([input, output, subset, subsetOutput].map(file => fs.unlink(file).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    })));
    await fs.rmdir(directory);
  });

  const task = { context: 'Карточка', professional: 'Профессиональный', conversational: 'Разговорный' };
  await fs.writeFile(input, JSON.stringify({
    suite: 'test',
    cases: [
      {
        id: 'R01',
        rubric: 'Результат',
        captureProgress: true,
        stages: [task, { ...task, context: 'Новая карточка' }],
      },
      {
        id: 'A12',
        rubric: 'Передачи',
        ...task,
        team: ['Диагноз', 'Изменение', 'Проверка'],
      },
    ],
  }));
  const args = [path.join(__dirname, '../scripts/bench-altair.js'), '--run', input, output];
  const env = { ...process.env, OLLAMA_HOST: '127.0.0.1:' + server.address().port, OLLAMA_MAX_LOADED_MODELS: '1' };
  await exec(process.execPath, args, { env });
  const rows = (await fs.readFile(output, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.equal(rows.length, 16);
  assert.equal(requests.length, 56);
  assert(requests.every(payload => !Object.hasOwn(payload, 'tools')));
  assert.equal(requests[1].messages[2].content, 'Проверено.');
  assert.equal(rows[0].turns[1].progress.at(-1)[0], 'Проверено.'.length);
  const team = rows.find(row => row.task === 'A12').turns;
  assert.deepEqual(team.slice(1).map(turn => turn.role), ['Диагност', 'Инженер', 'Проверяющий', 'Ведущая']);
  assert.equal(new Set(team.slice(1).map(turn => turn.stageModel.name)).size, 4);
  await exec(process.execPath, args, { env });
  assert.equal(requests.length, 56);

  await fs.writeFile(subset, JSON.stringify([{ ...models[0], context: 16384 }]));
  const pilot = path.join(__dirname, 'fixtures/bench-altair-pilot.json');
  await exec(process.execPath, [args[0], '--run', pilot, subsetOutput, '--models', subset], { env });
  const newRequests = requests.slice(56);
  assert.equal(newRequests.length, 8);
  assert(newRequests.every(payload => payload.model === models[0].name && payload.options.num_ctx === 16384));

  const fiveModels = [
    ...models.map(m => ({ ...m, context: 16384 })),
    { name: 'capri-inkling-heretic:eff02', digest: 'abcdef123456', context: 10240 },
  ];
  models.push({ name: 'capri-inkling-heretic:eff02', digest: 'abcdef123456' });
  await fs.unlink(subsetOutput);
  await fs.writeFile(subset, JSON.stringify(fiveModels));
  await exec(process.execPath, [args[0], '--run', input, subsetOutput, '--models', subset], { env });
  const fiveRows = (await fs.readFile(subsetOutput, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.equal(fiveRows.length, 20);
  const a12Five = fiveRows.find(row => row.task === 'A12');
  assert.deepEqual(a12Five.turns.slice(1).map(turn => turn.role), ['Диагност', 'Инженер', 'Проверяющий', 'Ведущая']);
});
