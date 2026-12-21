'use strict';
// Usage: node series.cjs <series-dir> <code-root> <one|phrases> [calls=5] [long|short] [opus|pcm|mp3] [off|dict|model] [inkling]
// Runs fixture.cjs once per call: waits until Tor is up, the phone long-polls and the greeting is
// ready, then rings (arm.once). Waits for the hang-up, keeps status.json, starts the next call.
// Stop: create <series-dir>\stop.series (the current call ends at the next step).
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const [dirArg, root, pieces = 'one', callsArg = '5', replyArg = '', formatArg = 'mp3', accentArg = '', brainArg = ''] = process.argv.slice(2);
const dir = path.resolve(dirArg);
const calls = Number(callsArg) || 5;
fs.mkdirSync(dir, { recursive: true });
const log = (o) => fs.appendFileSync(path.join(dir, 'series.log'), JSON.stringify({ at: new Date().toISOString(), ...o }) + '\n');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const read = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };

(async () => {
  log({ start: true, root, pieces, calls });
  for (let i = 1; i <= calls; i++) {
    if (fs.existsSync(path.join(dir, 'stop.series'))) break;
    const run = path.join(dir, `call-${i}`);
    fs.mkdirSync(run, { recursive: true });
    const child = spawn(process.execPath, [path.join(__dirname, 'fixture.cjs'), run, root, pieces, replyArg, formatArg, accentArg, brainArg], {
      windowsHide: true, stdio: 'ignore', env: { ...process.env, NODE_PATH: 'D:\\Capri\\capri-desktop\\node_modules' },
    });
    const exited = new Promise((r) => child.on('exit', (code) => r(code)));
    let armed = false; let code = null;
    child.on('exit', (c) => { code = c; });
    while (code === null) {
      await sleep(500);
      const st = read(path.join(run, 'status.json'));
      const ready = st && st.torReady && st.earsReady && st.wakeSeen > 0
        && st.times?.some((t) => t.phase === 'tts-prewarm-ready');
      if (!armed && ready) {
        await sleep(1500); // one more long-poll lands on this stand
        fs.writeFileSync(path.join(run, 'arm.once'), '');
        armed = true;
        log({ call: i, armed: true });
      }
      if (fs.existsSync(path.join(dir, 'stop.series'))) fs.writeFileSync(path.join(run, 'stop.once'), '');
    }
    await exited;
    const st = read(path.join(run, 'status.json'));
    log({ call: i, exit: code, state: st?.state, sockets: st?.sockets, ring: st?.ring });
    await sleep(3000);
  }
  log({ done: true });
})();
