'use strict';

// Her ears as a background process (ears-host.js), started with her and brought back if it falls.
// One place to ask: is it up, where does it listen, how do I teach it a voice.

const fs = require('node:fs');
const path = require('node:path');
const { fork } = require('node:child_process');

const DEFAULT_DIR = 'D:\\Capri\\models\\ears';
const DEFAULT_PORT = 8766;
const NEEDED = ['gigaam-ml-v2/encoder.int8.onnx', 'gigaam-ml-v2/tokens.txt', 'campplus_zh_en.onnx', 'silero_vad.onnx', 'emotion2vec-base/model.onnx'];

let child = null;
let ready = null;      // Promise<boolean> while starting / once up
let restarts = [];     // timestamps: at most 3 restarts a minute, then she waits for you
let last = { ok: false, error: 'ещё не запускались' };

const url = (voice = {}) => `http://127.0.0.1:${voice.earsPort || DEFAULT_PORT}`;
const missing = (dir) => NEEDED.filter((f) => !fs.existsSync(path.join(dir, f)));

/** Start (or reuse) the ears. Resolves true once they answer. */
function ensure(voice = {}, { dataDir } = {}) {
  if (child && ready) return ready;
  const dir = voice.earsDir || DEFAULT_DIR;
  const lack = missing(dir);
  if (lack.length) { last = { ok: false, error: `нет моделей ушей в ${dir}: ${lack.join(', ')}` }; return Promise.resolve(false); }
  const args = JSON.stringify({ dir, port: voice.earsPort || DEFAULT_PORT, data: dataDir || dir, threads: voice.earsThreads || 4, ced: voice.earsCed || 'ced-base',
    // her own voice, so the sentry never wakes on herself (ears-host.js)
    selfVoice: voice.ttsRef || 'D:\\Capri\\models\\voice\\altair_ref.wav', selfMatch: voice.selfMatch || 0.65 }); // her clips 0.68–0.79, other voices −0.02–0.22 (one low dark female 0.68)
  const proc = fork(path.join(__dirname, 'ears-host.js'), [args], {
    serialization: 'advanced', windowsHide: true, stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  });
  let tail = '';
  proc.stderr.on('data', (d) => { tail = (tail + d).slice(-800); });
  child = proc;
  ready = new Promise((resolve) => {
    const timer = setTimeout(() => { last = { ok: false, error: 'уши не поднялись за 90 с' }; resolve(false); }, 90000);
    proc.on('message', (m) => {
      if (m.ready) { clearTimeout(timer); last = { ok: true, port: m.port, loadMs: m.load_ms }; resolve(true); }
      if (m.error) { clearTimeout(timer); last = { ok: false, error: m.error }; resolve(false); }
    });
    proc.on('exit', (code) => {
      clearTimeout(timer);
      if (child === proc) { child = null; ready = null; }
      if (code === 75) { // the ears' planned refresh after a heavy file (ears-host.js): back at once, not counted
        setTimeout(() => ensure(voice, { dataDir }), 500);
      } else if (code) {
        last = { ok: false, error: `уши остановились (${code}) ${tail.replace(/\s+/g, ' ').slice(-300)}`.trim() };
        console.warn('[capri] ears:', last.error);
        const now = Date.now();
        restarts = restarts.filter((t) => now - t < 60000);
        if (restarts.length < 3) { restarts.push(now); setTimeout(() => ensure(voice, { dataDir }), 2000); }
      }
      resolve(false);
    });
  });
  return ready;
}

function stop() {
  const proc = child; child = null; ready = null;
  if (proc && !proc.killed) proc.kill();
}

const status = () => ({ ...last, running: Boolean(child) });

module.exports = { ensure, stop, status, url, missing, DEFAULT_DIR, DEFAULT_PORT };
