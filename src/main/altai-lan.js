'use strict';

const fs = require('node:fs');
const readline = require('node:readline');
const { spawn: spawnProcess } = require('node:child_process');

let current;
let restartTimer;
let requestId = 0;

function finish(run, error, qr) {
  const request = run.pending;
  if (!request) return;
  run.pending = null;
  clearTimeout(request.timer);
  if (error) request.reject(error);
  else request.resolve(qr);
}

function terminate(run) {
  run.stopping = true;
  finish(run, new Error('Локальный мост остановлен.'));
  run.child.kill();
}

function start(options) {
  const { exe, stateDir, port, log = () => {}, spawn = spawnProcess } = options;
  clearTimeout(restartTimer);
  if (current) {
    if (!current.stopping && current.port === port) return;
    current.next = options;
    if (!current.stopping) terminate(current);
    return;
  }
  if (!fs.existsSync(exe)) {
    log('Не найден altai-link.exe.');
    return;
  }

  let child;
  try {
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    child = spawn(exe, [
      'lan-serve', '--state', stateDir, '--forward', `127.0.0.1:${port}`, '--control', 'stdin',
    ], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  } catch {
    log('Не удалось запустить локальный мост.');
    return;
  }
  const run = { child, port, ready: false, stopping: false, pending: null, next: null };
  current = run;

  readline.createInterface({ input: child.stdout }).on('line', (line) => {
    let event;
    try { event = JSON.parse(line); } catch { return; }
    if (event.event === 'ready') {
      run.ready = true;
      log('QUIC готов.');
    }
    if (event.event === 'invite' && run.pending?.id === event.id) {
      finish(run, event.ok === true ? null : new Error('Не удалось создать приглашение. Проверь локальную сеть и путь к файлу.'), event.qr);
    }
  });
  child.stderr.resume();
  child.stdin.on('error', () => finish(run, new Error('Связь с локальным мостом прервалась.')));
  child.on('error', () => finish(run, new Error('Локальный мост не запустился.')));
  child.once('close', (code) => {
    finish(run, new Error('Локальный мост завершился.'));
    if (current !== run) return;
    current = null;
    if (run.next) {
      start(run.next);
    } else if (!run.stopping) {
      log(`QUIC завершился (код ${code ?? 'нет'}).`);
      if (run.ready) {
        restartTimer = setTimeout(() => start(options), 3000);
        restartTimer.unref?.();
      }
    }
  });
}

function stop() {
  clearTimeout(restartTimer);
  if (current) {
    current.next = null;
    if (!current.stopping) terminate(current);
  }
}

function ready() {
  return Boolean(current?.ready && !current.stopping);
}

async function saveInvitation(file, access) {
  if (!ready()) throw new Error('Локальный мост ещё не готов.');
  const run = current;
  if (run.pending) throw new Error('Приглашение уже создаётся.');
  const id = ++requestId;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => finish(run, new Error('Локальный мост не ответил на запрос приглашения.')), 5000);
    run.pending = { id, timer, resolve, reject };
    run.child.stdin.write(JSON.stringify({ id, file, access }) + '\n', (error) => {
      if (error && run.pending?.id === id) {
        finish(run, new Error('Не удалось передать запрос локальному мосту.'));
      }
    });
  });
}

async function invitationSvg(access) {
  const qr = require('qrcode-generator')(0, 'M');
  const invite = await saveInvitation(null, access);
  if (invite?.version !== 2 || !Array.isArray(invite.targets) || !invite.targets.length ||
      typeof invite.ca !== 'string' || typeof invite.token !== 'string') {
    throw new Error('Мост не вернул приглашение. Обнови altai-link.');
  }
  const { version, targets, ca, token } = invite;
  qr.addData('ALTAIRE-LAN-2:' + JSON.stringify({ version, targets, ca, token }));
  qr.make();
  return qr.createSvgTag(4);
}

module.exports = { start, stop, ready, saveInvitation, invitationSvg };
