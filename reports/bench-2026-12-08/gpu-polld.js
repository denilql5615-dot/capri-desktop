// GPU every second (nvidia-smi -f did not write here). Stops with the run.
const fs = require('fs'); const path = require('path'); const { execFile } = require('child_process');
const OUT = path.join(__dirname, 'hard10d-hw', 'gpu2.csv');
const q = ['--query-gpu=timestamp,temperature.gpu,utilization.gpu,utilization.memory,power.draw,memory.used,clocks.sm,clocks.mem,clocks_throttle_reasons.active,pstate', '--format=csv,noheader'];
setInterval(() => execFile('C:/Windows/System32/nvidia-smi.exe', q, { timeout: 3000, windowsHide: true }, (e, o) => { if (o) fs.appendFileSync(OUT, o.trim() + '\n'); }), 1000);
setInterval(() => { try { if (/live Altair started|live start failed/.test(fs.readFileSync(path.join(__dirname, 'hard10d.out'), 'utf8'))) process.exit(0); } catch {} }, 5000);
