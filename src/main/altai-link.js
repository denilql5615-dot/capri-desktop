'use strict';

// ALTAI:RE link (step 1): the phone reaches this PC app to app, no router setup and no Termux.
// altai-link.exe (Rust, Arti = Tor in Rust, D:\Capri\altai-link) hosts one onion service with client
// authorization and forwards every stream to the phone bridge (127.0.0.1:<port>). The phone app carries
// the same library (libaltai_link.so) and opens a local door to it. Tor here is a transport to home only.
// Runs beside the old tor-bridge.js (tor.exe + Termux door) until the phone has moved over.
//
// Folder (root): clients/phone.auth (public key), phone-client.json (the phone's key pair, handed to the
// phone at pairing), state/ (Arti: keeps the onion address stable), onion.txt, altai-link.pid.

const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { clientKeys } = require('./tor-bridge');

/** Makes the folder and the phone's key pair once; returns { keys, clientsDir, stateDir }. Never prints a key. */
function prepare({ root }) {
  const clientsDir = path.join(root, 'clients');
  const stateDir = path.join(root, 'state');
  fs.mkdirSync(clientsDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  const keyFile = path.join(root, 'phone-client.json');
  let keys = null;
  try { keys = JSON.parse(fs.readFileSync(keyFile, 'utf8')); } catch { /* first run */ }
  if (!keys?.publicKey || !keys?.privateKey) {
    keys = clientKeys();
    fs.writeFileSync(keyFile, JSON.stringify(keys), { mode: 0o600 });
  }
  fs.writeFileSync(path.join(clientsDir, 'phone.auth'), `descriptor:x25519:${keys.publicKey}\n`);
  return { keys, clientsDir, stateDir };
}

function onion(root) {
  try { return fs.readFileSync(path.join(root, 'onion.txt'), 'utf8').trim() || null; } catch { return null; }
}

/** What the phone needs to open its door: the address and its private key. Null until the service is up once. */
function pairing({ root }) {
  const host = onion(root);
  if (!host) return null;
  const { keys } = prepare({ root });
  return { onion: host, clientKey: keys.privateKey };
}

let child = null;
let reverse = null;
let reverseTimer;
let lastLan = null;

// The phone listens on LAN. Its saved mTLS pair is independent of Tor bootstrap.
function startReverse(options) {
  const { exe, dir, port, spawn, log } = options;
  if (!dir || reverse || stopping || !fs.existsSync(path.join(dir, 'lan-pair.json'))) return;
  clearTimeout(reverseTimer);
  const retry = () => {
    log('QUIC stopped, retry in 15 s');
    reverseTimer = setTimeout(() => startReverse(options), 15000);
    reverseTimer.unref?.();
  };
  let proc;
  try {
    proc = spawn(exe, ['lan-reverse-forward', '--state', dir, '--forward', `127.0.0.1:${port}`],
      { windowsHide: true, stdio: 'ignore' });
  } catch { retry(); return; }
  reverse = proc;
  proc.on('error', () => log('QUIC process error'));
  proc.once('close', () => {
    if (reverse !== proc) return;
    reverse = null;
    if (!stopping) retry();
  });
}

function restartReverse() {
  clearTimeout(reverseTimer);
  const old = reverse;
  reverse = null;
  if (old) try { old.kill(); } catch { /* gone */ }
  if (!stopping && lastLan) startReverse(lastLan);
}

async function pairReverse({ exe, dir, inviteFile, access, spawn = require('node:child_process').spawn }) {
  if (!exe || !fs.existsSync(exe)) throw new Error('Не найден локальный мост altai-link-lan.exe.');
  if (!inviteFile || !fs.existsSync(inviteFile)) throw new Error('Не найден файл приглашения от телефона.');
  if (!access || typeof access.token !== 'string' || !access.token) throw new Error('Недоступен ключ доступа к мосту.');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return new Promise((resolve, reject) => {
    let settled = false;
    let paired = false;
    let proc;
    const done = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve({ ok: true });
    };
    try {
      proc = spawn(exe, [
        'lan-pair', '--state', dir, '--invite-file', inviteFile, '--access', 'stdin', '--replace', 'true',
      ], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch {
      done(new Error('Не удалось запустить локальный мост для привязки.'));
      return;
    }
    const timer = setTimeout(() => {
      try { proc.kill(); } catch { /* gone */ }
      done(new Error('Превышено время ожидания привязки к телефону.'));
    }, 15000);
    timer.unref?.();

    readline.createInterface({ input: proc.stdout }).on('line', (line) => {
      let ev;
      try { ev = JSON.parse(line); } catch { return; }
      if (ev.event === 'paired') paired = true;
      else if (ev.event === 'fatal') {
        done(new Error('Не удалось связаться с телефоном. Проверь Wi‑Fi и срок действия приглашения.'));
      }
    });
    proc.stderr?.resume();
    proc.stdin?.on('error', () => {});
    proc.on('error', () => done(new Error('Ошибка процесса привязки.')));
    proc.once('close', (code) => {
      if (code === 0 && paired) {
        restartReverse();
        done(null);
      } else {
        done(new Error('Привязка не завершилась. Проверь, что телефон и ПК в одной локальной сети.'));
      }
    });
    try {
      proc.stdin.write(JSON.stringify(access) + '\n');
      proc.stdin.end();
    } catch {
      done(new Error('Не удалось передать параметры доступа мосту.'));
    }
  });
}
let state = { state: 'stopped', error: null, since: null, restarts: 0 };
let stopping = false;
let restartTimer = null;

function killStale(pidFile, kill) {
  try {
    const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    if (Number.isInteger(pid) && pid > 0 && pid !== process.pid) kill(pid);
  } catch { /* none or gone */ }
}

/**
 * Starts altai-link.exe serve (one child, restarted with backoff while she runs; it dies with her).
 * log(line) gets short status lines, never keys.
 */
function start({ exe, root, lan, port = 8770, spawn = require('node:child_process').spawn, kill = (pid) => process.kill(pid), log = () => {} }) {
  if (lan) lastLan = { exe: lan.exe, dir: lan.dir, port, spawn, log };
  if (child) return { ok: true, started: false };
  if (!exe || !fs.existsSync(exe)) return { ok: false, error: `нет altai-link.exe (${exe || 'путь не задан'})` };
  const { clientsDir, stateDir } = prepare({ root });
  const pidFile = path.join(root, 'altai-link.pid');
  // a copy left by a crashed Electron still holds Arti's state lock
  killStale(pidFile, kill);
  stopping = false;
  if (lastLan) startReverse(lastLan);
  const c = spawn(exe, ['serve', '--state', stateDir, '--clients', clientsDir, '--forward', `127.0.0.1:${port}`], {
    windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  child = c;
  state = { ...state, state: 'starting', error: null, since: Date.now() };
  try { fs.writeFileSync(pidFile, String(c.pid)); } catch { /* best effort */ }
  readline.createInterface({ input: c.stdout }).on('line', (line) => {
    let ev;
    try { ev = JSON.parse(line); } catch { return; }
    if (ev.event === 'ready' && ev.onion) {
      fs.writeFileSync(path.join(root, 'onion.txt'), ev.onion);
      state = { ...state, state: 'ready', version: ev.version || null };
      log('ready');
    } else if (ev.event === 'status') {
      state = { ...state, service: ev.state };
    } else if (ev.event === 'bridge_down' || ev.event === 'fatal' || ev.event === 'stream_error') {
      state = { ...state, error: String(ev.error || ev.event).slice(0, 300) };
      log(`${ev.event}: ${state.error}`);
    } else if (ev.event === 'bootstrapped') {
      state = { ...state, state: 'bootstrapped' };
    }
  });
  c.stderr?.on('data', () => { /* Arti logs nothing without a subscriber; ignore stray output */ });
  c.on('error', (err) => { state = { ...state, state: 'failed', error: err.message }; });
  c.on('exit', (code) => {
    if (child === c) child = null;
    try { fs.unlinkSync(pidFile); } catch { /* gone */ }
    if (stopping) { state = { ...state, state: 'stopped' }; return; }
    state = { ...state, state: 'exited', restarts: state.restarts + 1, error: state.error || `exit ${code}` };
    log(`exited (${code}), restart in ${Math.min(60, 5 * state.restarts)} s`);
    clearTimeout(restartTimer);
    restartTimer = setTimeout(() => start({ exe, root, lan, port, spawn, kill, log }), Math.min(60, 5 * state.restarts) * 1000);
    restartTimer.unref?.();
  });
  return { ok: true, started: true };
}

function stop() {
  stopping = true;
  lastLan = null;
  clearTimeout(reverseTimer);
  if (reverse) try { reverse.kill(); } catch { /* gone */ }
  reverse = null;
  clearTimeout(restartTimer);
  if (child) try { child.kill(); } catch { /* gone */ }
  child = null;
}

/** Snapshot for the bridge doctor; never a key. */
function status({ root } = {}) {
  return { ...state, running: Boolean(child), onion: root ? onion(root) : null };
}

module.exports = { prepare, pairing, start, stop, status, pairReverse, restartReverse };
