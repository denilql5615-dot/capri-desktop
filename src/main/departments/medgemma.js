'use strict';

const childProcess = require('node:child_process');
const { randomBytes } = require('node:crypto');
const fs = require('node:fs');
const { freemem } = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

const lib = path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Ollama', 'lib', 'ollama');
const bin = path.join(lib, 'llama-server.exe');
const cuda = path.join(lib, 'cuda_v13');
const weights = 'D:/Capri/models/MedGemma-2-26B-A4B/medgemma-2-26B-A4B-it-UD-Q4_K_XL.gguf';
const model = 'medgemma-2-26b-a4b';
const url = 'http://127.0.0.1:18798';
const available = () => fs.existsSync(bin) && fs.existsSync(weights);
let child;

function stop() {
  if (child && child.exitCode === null && !child.killed) child.kill();
}

function ramGuard(abort) {
  let low = 0;
  return (free) => {
    low = free < 2 * 1024 ** 3 ? low + 1 : 0;
    if (low === 5) abort(new Error('MedGemma остановлена: свободно менее 2 ГиБ RAM в течение 5 секунд.'));
  };
}

// One text turn per process. Wait for exit before the caller restores Inkling.
async function generate(messages, signal) {
  signal?.throwIfAborted();
  if (child || !available()) throw new Error('MedGemma занята или не установлена.');
  const key = randomBytes(32).toString('hex');
  const alias = model + '-' + randomBytes(12).toString('hex');
  const controller = new AbortController();
  const active = AbortSignal.any([controller.signal, AbortSignal.timeout(240000), ...(signal ? [signal] : [])]);
  const proc = child = childProcess.spawn(bin, [
    '--model', weights, '--alias', alias, '--host', '127.0.0.1', '--port', '18798', '--no-webui', '--offline',
    '--jinja', '--device', 'CUDA0', '-ngl', 'auto', '-fit', 'on', '-fitt', '500',
    '-c', '8192', '-np', '1', '--flash-attn', 'on', '-b', '128', '-ub', '64',
    '--cache-type-k', 'q4_0', '--cache-type-v', 'q4_0',
    '-t', '8', '-lm', 'none', '--no-host', '--no-mmproj',
  ], { cwd: cuda, windowsHide: true, stdio: 'ignore',
    env: { ...process.env, PATH: `${cuda};${lib};${process.env.PATH}`, LLAMA_API_KEY: key } });
  const exited = new Promise((resolve) => {
    proc.once('error', (err) => controller.abort(err));
    proc.once('close', (code) => {
      controller.abort(new Error(`Сервер MedGemma завершился (код ${code}).`));
      resolve();
    });
  });
  const check = ramGuard((err) => controller.abort(err));
  const timer = setInterval(() => check(freemem()), 1000);
  const headers = { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' };
  try {
    const startup = AbortSignal.any([active, AbortSignal.timeout(90000)]);
    for (;;) {
      startup.throwIfAborted();
      const res = await fetch(url + '/v1/models', { headers, signal: startup, redirect: 'error' }).catch(() => null);
      if (res?.ok) {
        const { data } = await res.json();
        if (!data?.some((m) => m.id === alias)) throw new Error('Неожиданная модель на порту MedGemma.');
        break;
      }
      await res?.body?.cancel();
      await delay(400, null, { signal: startup });
    }
    const res = await fetch(url + '/v1/chat/completions', {
      method: 'POST', headers, signal: active, redirect: 'error',
      body: JSON.stringify({ messages, stream: false, max_tokens: 1150, temperature: 0.2 }),
    });
    if (!res.ok) throw new Error(`Ошибка MedGemma (HTTP ${res.status}).`);
    const { choices, usage } = await res.json();
    const text = choices?.[0]?.message?.content?.trim();
    if (!text || choices[0].finish_reason !== 'stop') throw new Error(`MedGemma не завершила ответ (${choices?.[0]?.finish_reason || 'пусто'}, ${usage?.completion_tokens ?? '?'} токенов)`);
    return { text, usage: { model, promptTokens: usage?.prompt_tokens, evalTokens: usage?.completion_tokens, numCtx: 8192 } };
  } catch (error) {
    active.throwIfAborted();
    throw error;
  } finally {
    clearInterval(timer);
    stop();
    await exited;
    child = null;
  }
}

module.exports = { available, model, generate, stop, ramGuard };
