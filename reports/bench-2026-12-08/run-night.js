// Night bench 2026-12-08: each candidate in its own bench Altair (engine set by env), one results file.
// Usage: node run-night.js [--smoke] [--from=<key>] [--only=<key>]
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const DIR = __dirname;
const RUNNER = path.join(DIR, '..', '..', 'scripts', 'bench-6models-live.js');
const args = process.argv.slice(2);
const smoke = args.includes('--smoke');
const from = args.find((a) => a.startsWith('--from='))?.slice(7);
const only = args.find((a) => a.startsWith('--only='))?.slice(7);
const OUT = path.join(DIR, smoke ? 'smoke.jsonl' : 'results.jsonl');
const STATUS = path.join(DIR, 'night-status.json');
const LOG = path.join(DIR, smoke ? 'smoke.log' : 'night.log');
let all = JSON.parse(fs.readFileSync(path.join(DIR, 'candidates.json'), 'utf8'));
if (only) all = all.filter((c) => c.key === only);
if (from) all = all.slice(Math.max(0, all.findIndex((c) => c.key === from)));
const log = (m) => { const line = `${new Date().toISOString()} ${m}`; console.log(line); fs.appendFileSync(LOG, line + '\n'); };
const status = (o) => fs.writeFileSync(STATUS, JSON.stringify({ at: new Date().toISOString(), smoke, ...o }, null, 1));

const { execSync } = require('node:child_process');
const alive = (img) => { try { return execSync(`tasklist /FI "IMAGENAME eq ${img}" /NH`, { windowsHide: true }).toString().toLowerCase().includes(img); } catch { return false; } };
// a fresh bench Altair per candidate: its engine comes from the env, so whatever runs on the debug port quits first
async function quitAltair() {
  try { await fetch('http://127.0.0.1:47823/debug/menu', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ click: 'Выйти' }), signal: AbortSignal.timeout(4000) }); } catch {}
  for (let i = 0; i < 60 && (alive('strata-poly.exe') || alive('electron.exe')); i++) await new Promise((r) => setTimeout(r, 2000));
  log(`quit: strata-poly=${alive('strata-poly.exe')} electron=${alive('electron.exe')}`);
}

function runOne(c) {
  return new Promise((resolve) => {
    const modelsFile = path.join(DIR, `.model-${c.key}.json`);
    const { env, args: extra, ...model } = c;
    fs.writeFileSync(modelsFile, JSON.stringify([model], null, 1));
    const runArgs = [RUNNER, `--models=${modelsFile}`, `--out=${OUT}`, ...(smoke ? ['--tasks=M01,C02,I01'] : extra)];
    const childEnv = { ...process.env, CAPRI_BENCH_HEARTBEAT: path.join(DIR, 'runner-heartbeat.json'), ...env };
    log(`START ${c.key} env=${JSON.stringify(env)} args=${runArgs.slice(1).join(' ')}`);
    const p = spawn(process.execPath, runArgs, { cwd: path.join(DIR, '..', '..'), env: childEnv, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const sink = fs.createWriteStream(path.join(DIR, `${smoke ? 'smoke' : 'run'}-${c.key}.log`), { flags: 'a' });
    p.stdout.pipe(sink); p.stderr.pipe(sink);
    p.on('exit', (code) => { log(`END ${c.key} exit=${code}`); resolve(code); });
  });
}

(async () => {
  for (const c of all) {
    status({ state: 'running', candidate: c.key });
    await quitAltair();
    let code = await runOne(c);
    if (code !== 0 && !smoke) { log(`RETRY ${c.key} after exit ${code}`); await quitAltair(); code = await runOne(c); }
  }
  await quitAltair();
  status({ state: 'done' });
  log('ALL DONE');
  // her live self back for the morning (not after a smoke test)
  if (!smoke) { try { execSync('schtasks /Run /TN "\\GENESIS\\LaunchAltairVisible"', { windowsHide: true }); log('live Altair started'); } catch (e) { log('live Altair start failed: ' + e.message); } }
})();
