// 2026-12-08 day: the same 10 hardest tasks on Turbo 64K, PolyStrata 64K and 128K (requant, loop-bf16, 8 threads,
// 1.5 GB VRAM reserve; GPU clock capped by Danyal for all three). Effort medium, as live.
// Picked from the night: most failed checks, then the longest time. Results: hard10b.jsonl. Live Altair back at the end.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawn, execSync } = require('node:child_process');
const DIR = __dirname;
const TASKS = 'M08,C09,O12,I05,D07,S11,E04,T08,V03,R10';
const alive = (img) => { try { return execSync(`tasklist /FI "IMAGENAME eq ${img}" /NH`, { windowsHide: true }).toString().toLowerCase().includes(img); } catch { return false; } };
const log = (m) => { const l = `${new Date().toISOString()} ${m}`; console.log(l); fs.appendFileSync(path.join(DIR, 'hard10b.log'), l + '\n'); };
async function quitAltair() {
  try { await fetch('http://127.0.0.1:47823/debug/menu', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ click: 'Выйти' }), signal: AbortSignal.timeout(4000) }); } catch {}
  for (let i = 0; i < 60 && (alive('strata-poly.exe') || alive('electron.exe')); i++) await new Promise((r) => setTimeout(r, 2000));
  log(`quit: strata-poly=${alive('strata-poly.exe')} electron=${alive('electron.exe')}`);
}
const BASE = JSON.parse(fs.readFileSync(path.join(DIR, "candidates.json"), "utf8"));
const pick = (k) => BASE.find((x) => x.key === k);
const RUNS = [
  { ...pick("inkling_turbo_ctl"), key: "hard_turbo64", effort: "medium" },
  { ...pick("inkling_poly64"), key: "hard_poly64", effort: "medium" },
  { ...pick("inkling_poly128"), key: "hard_poly128", effort: "medium" },
];
const phase = (m) => fs.appendFileSync(path.join(DIR, "hard10b-hw", "phases.txt"), `${new Date().toTimeString().slice(0, 8)} ${m}
`);
(async () => {
  fs.mkdirSync(path.join(DIR, "hard10b-hw"), { recursive: true });
  for (const c of RUNS) {
    const { env, args: _a, ...model } = c;
    const mf = path.join(DIR, ".model-hard10b.json");
    fs.writeFileSync(mf, JSON.stringify([model], null, 1));
    await quitAltair();
    phase(`${c.key} cool-down 60s`); await new Promise((r) => setTimeout(r, 60000));
    // requant, loop-bf16, threads 8 and the VRAM reserve are in SPECS.inkling.tail now: no extra args
    const childEnv = { ...process.env, CAPRI_BENCH_HEARTBEAT: path.join(DIR, "runner-heartbeat.json"), ...env, CAPRI_POLY_INKLING_ARGS: "" };
    const runArgs = [path.join(DIR, "..", "..", "scripts", "bench-6models-live.js"), `--models=${mf}`, `--out=${path.join(DIR, "hard10b.jsonl")}`, `--tasks=${TASKS}`];
    log(`START ${c.key} env=${JSON.stringify(env)}`); phase(`${c.key} START`);
    const code = await new Promise((res) => {
      const p = spawn(process.execPath, runArgs, { cwd: path.join(DIR, "..", ".."), env: childEnv, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
      const sink = fs.createWriteStream(path.join(DIR, `run-hard10b-${c.key}.log`), { flags: "a" });
      p.stdout.pipe(sink); p.stderr.pipe(sink);
      p.on("exit", res);
    });
    log(`END ${c.key} exit=${code}`); phase(`${c.key} END exit=${code}`);
  }
  await quitAltair();
  try { execSync(String.raw`schtasks /Run /TN "\GENESIS\LaunchAltairVisible"`, { windowsHide: true }); log("live Altair started"); } catch (e) { log("live start failed " + e.message); }
})();
