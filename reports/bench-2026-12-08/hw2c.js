// Hardware log for hard10c: GPU (nvidia-smi, 1 s), GPU memory spill to RAM (typeperf, 1 s), UI lag probe (1 s worst of 100 ms ticks),
// system counters + top processes by CPU and RAM (PowerShell, every 5 s). Stops when hard10c.out says live Altair started.
'use strict';
const fs = require('fs'); const path = require('path'); const { spawn, execFile } = require('child_process');
const D = __dirname; const H = path.join(D, 'hard10c-hw'); fs.mkdirSync(H, { recursive: true });
const kids = [];
kids.push(spawn('C:/Windows/System32/nvidia-smi.exe', ['--query-gpu=timestamp,temperature.gpu,utilization.gpu,utilization.memory,power.draw,memory.used,clocks.sm,clocks.mem,clocks_throttle_reasons.active,fan.speed,pstate', '--format=csv,noheader', '-lms', '1000', '-f', path.join(H, 'gpu.csv')], { windowsHide: true }));
kids.push(spawn('typeperf', ['-cf', path.join(D, 'gpu-ctr.txt'), '-si', '1', '-o', path.join(H, 'gpumem.csv'), '-y'], { windowsHide: true }));
let last = Date.now(), worst = 0;
setInterval(() => { const n = Date.now(); worst = Math.max(worst, n - last - 100); last = n; }, 100);
setInterval(() => { fs.appendFileSync(path.join(H, 'lag.csv'), `${new Date().toTimeString().slice(0, 8)},${worst}\n`); worst = 0; }, 1000);
const sample = () => execFile('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(D, 'hw2-sample.ps1')], { timeout: 20000, windowsHide: true }, (e, out) => { if (out && out.trim().startsWith('{')) fs.appendFileSync(path.join(H, 'sys.jsonl'), out.trim() + '\n'); else fs.appendFileSync(path.join(H, 'sys.jsonl'), JSON.stringify({ t: new Date().toTimeString().slice(0, 8), err: String(e?.message || 'empty').slice(0, 80) }) + '\n'); });
setInterval(sample, 10000); sample();
setInterval(() => { try { if (/live Altair started|live start failed/.test(fs.readFileSync(path.join(D, 'hard10c.out'), 'utf8'))) { for (const k of kids) try { k.kill(); } catch {} process.exit(0); } } catch {} }, 5000);

