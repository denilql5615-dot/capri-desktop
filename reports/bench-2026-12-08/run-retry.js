// Retry pass: each candidate's failed tasks once more (same engine env); Qwen with mmapModel (its experts are
// mapped files: the low-RAM stop does not apply, the commit one does). Then her live self back.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawn, execSync } = require('node:child_process');
const DIR = __dirname;
const RUNNER = path.join(DIR, '..', '..', 'scripts', 'bench-6models-live.js');
const OUT = path.join(DIR, 'results.jsonl');
const LOG = path.join(DIR, 'night.log');
const log = (m) => { const l = `${new Date().toISOString()} [retry] ${m}`; console.log(l); fs.appendFileSync(LOG, l + '\n'); };
const alive = (img) => { try { return execSync(`tasklist /FI "IMAGENAME eq ${img}" /NH`, { windowsHide: true }).toString().toLowerCase().includes(img); } catch { return false; } };
async function quitAltair() {
  try { await fetch('http://127.0.0.1:47823/debug/menu', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ click: 'Выйти' }), signal: AbortSignal.timeout(4000) }); } catch {}
  for (let i = 0; i < 60 && (alive('strata-poly.exe') || alive('electron.exe')); i++) await new Promise((r) => setTimeout(r, 2000));
}
const last = new Map();
for (const l of fs.readFileSync(OUT, 'utf8').split('\n').filter(Boolean)) { try { const r = JSON.parse(l); last.set(r.key, r); } catch {} }
const failed = {};
for (const r of last.values()) if (r.status !== 'ok') (failed[r.model.key] ||= []).push(r.task);
(async () => {
  for (const c of JSON.parse(fs.readFileSync(path.join(DIR, 'candidates.json'), 'utf8'))) {
    const tasks = failed[c.key];
    if (!tasks?.length) continue;
    await quitAltair();
    const { env, args: _a, ...model } = c;
    if (c.key === 'qwen4_poly') model.mmapModel = true;
    const mf = path.join(DIR, `.model-${c.key}.json`);
    fs.writeFileSync(mf, JSON.stringify([model], null, 1));
    log(`${c.key}: ${tasks.join(',')}`);
    await new Promise((resolve) => {
      const p = spawn(process.execPath, [RUNNER, `--models=${mf}`, `--out=${OUT}`, `--tasks=${tasks.join(',')}`], { cwd: path.join(DIR, '..', '..'), env: { ...process.env, CAPRI_BENCH_HEARTBEAT: path.join(DIR, 'runner-heartbeat.json'), ...env }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      const sink = fs.createWriteStream(path.join(DIR, `retry-${c.key}.log`), { flags: 'a' }); p.stdout.pipe(sink); p.stderr.pipe(sink);
      p.on('exit', (code) => { log(`${c.key} exit=${code}`); resolve(); });
    });
  }
  await quitAltair();
  try { execSync('schtasks /Run /TN "\GENESIS\LaunchAltairVisible"', { windowsHide: true }); log('live Altair started'); } catch (e) { log('live Altair start failed: ' + e.message); }
  log('RETRY DONE');
})();
