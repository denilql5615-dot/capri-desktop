// One row per task: speed, then RAM and VRAM measured inside that task's own time window (start .. start+elapsed).
// node per-task-report.js <prefix> [title]   e.g. node per-task-report.js hard10e "PolyStrata 256K"
// Reads <prefix>.jsonl (results) and <prefix>-hw/ (gpu2.csv 1 s, gpumem.csv 1 s, sys.jsonl 10 s, lag.csv 1 s).
'use strict';
const fs = require('fs');
const path = require('path');

const D = __dirname;
const prefix = process.argv[2] || 'hard10e';
const title = process.argv[3] || prefix;
const H = path.join(D, `${prefix}-hw`);
const TOTAL_RAM_GB = 31.2; // what Windows sees of 32 GB

const f1 = (x, d = 1) => (Number.isFinite(x) ? x.toFixed(d).replace('.', ',') : '—');
const max = (a) => (a.length ? Math.max(...a) : NaN);
const min = (a) => (a.length ? Math.min(...a) : NaN);
const hms = (d) => d.toTimeString().slice(0, 8);

const onlyKey = process.argv[4] || null; // hard10b holds three variants
const rows = fs.readFileSync(path.join(D, `${prefix}.jsonl`), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
  .filter((r) => !onlyKey || r.model.key === onlyKey);

// GPU every second: time, temp, util, mem util, watts, VRAM MiB, clock
const gpu = fs.readFileSync(path.join(H, 'gpu2.csv'), 'utf8').trim().split(/\r?\n/).map((l) => l.split(', '))
  .filter((a) => a.length >= 9).map((a) => ({ t: a[0].slice(11, 19), temp: +a[1], util: parseFloat(a[2]), w: parseFloat(a[4]), vram: parseFloat(a[5]) }));

// NVIDIA memory held in RAM (shared usage of the adapter with the big dedicated usage)
const q = (l) => (l.match(/"([^"]*)"/g) || []).map((x) => x.slice(1, -1));
const gm = fs.readFileSync(path.join(H, 'gpumem.csv'), 'utf8').trim().split(/\r?\n/);
const gh = q(gm[0]);
const gr = gm.slice(1).map(q);
const luids = [...new Set(gh.slice(1).map((x) => (x.match(/luid_[^)]*/) || [''])[0]))];
const nv = luids.find((id) => { const i = gh.findIndex((x) => x.includes(id) && /Dedicated/.test(x)); return max(gr.map((r) => +r[i] || 0)) > 4 * 2 ** 30; });
const shI = gh.findIndex((x) => x.includes(nv) && /Shared/.test(x));
const spill = gr.map((r) => ({ t: (r[0] || '').slice(11, 19), gb: (+r[shI] || 0) / 2 ** 30 }));

// system every 10 s: free RAM, commit, CPU, top processes' private RAM
const sys = fs.readFileSync(path.join(H, 'sys.jsonl'), 'utf8').split('\n').filter(Boolean)
  .map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter((x) => x && !x.err);
const procGb = (x, re) => String(x.ram || '').split(' ').filter((p) => re.test(p)).reduce((s, p) => s + (+p.split('=')[1] || 0), 0);
const lag = fs.readFileSync(path.join(H, 'lag.csv'), 'utf8').trim().split(/\r?\n/).map((l) => l.split(',')).map(([t, v]) => ({ t, v: +v }));

const inW = (t, a, b) => t >= a && t <= b;
const out = [];
out.push(`## ${title}: по каждой задаче`, '');
out.push('Окно задачи — её конец (`startedAt` в строке результата) минус `elapsedMs`. RAM всего 31,2 ГБ (видит Windows). «Модель в RAM» — частная память процесса движка (`strata-poly` или `llama-server`), «Видеопамять NVIDIA в RAM» — то, что драйвер вынес из 8 ГБ в оперативку. Системная память замеряется раз в 10 с, видеокарта — раз в 1 с.', '');
out.push('| Задача | Итог | Время, с | ток/с | Свободно RAM мин., ГБ | Занято RAM макс., ГБ | Inkling (strata-poly) в RAM макс., ГБ | Altair (Electron) в RAM, ГБ | Camoufox в RAM макс., ГБ | VRAM занято мин.–макс., МиБ | Видеопамять NVIDIA в RAM макс., ГБ | GPU °C макс. | GPU Вт макс. | CPU макс., % | Фриз, мс |');
out.push('|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
const order = ['M08', 'C09', 'O12', 'I05', 'D07', 'S11', 'E04', 'T08', 'V03', 'R10'];
for (const r of [...rows].sort((a, b) => order.indexOf(a.task) - order.indexOf(b.task))) {
  // the runner stamps `startedAt` when it writes the row, i.e. at the task's end
  const end = new Date(r.startedAt);
  const a = hms(new Date(end.getTime() - r.elapsedMs));
  const b = hms(end);
  // a 10 s sampler: take the samples inside the window, or the nearest one for a short task
  let S = sys.filter((x) => inW(x.t, a, b));
  if (!S.length) S = [sys.reduce((best, x) => (Math.abs(Date.parse(`1970-01-01T${x.t}Z`) - Date.parse(`1970-01-01T${a}Z`)) < Math.abs(Date.parse(`1970-01-01T${best.t}Z`) - Date.parse(`1970-01-01T${a}Z`)) ? x : best), sys[0])];
  const G = gpu.filter((x) => inW(x.t, a, b));
  const P = spill.filter((x) => inW(x.t, a, b));
  const L = lag.filter((x) => inW(x.t, a, b));
  const freeMin = min(S.map((x) => x.availGB));
  out.push(`| ${r.task} | ${r.status === 'ok' ? 'ok' : `**${r.status}**`} | ${f1(r.elapsedMs / 1000, 0)} | ${f1(r.tokPerSec)} | ${f1(freeMin, 2)} | ${f1(TOTAL_RAM_GB - freeMin, 1)} | ${f1(max(S.map((x) => procGb(x, /^strata-poly=/))), 2)} | ${f1(max(S.map((x) => procGb(x, /^electron/))), 2)} | ${f1(max(S.map((x) => procGb(x, /^camoufox/))), 2)} | ${min(G.map((x) => x.vram))}–${max(G.map((x) => x.vram))} | ${f1(max(P.map((x) => x.gb)), 2)} | ${f1(max(G.map((x) => x.temp)), 0)} | ${f1(max(G.map((x) => x.w)), 0)} | ${f1(max(S.map((x) => x.cpuUtil)), 0)} | ${max(L.map((x) => x.v))} |`);
}
void order;
console.log(out.join('\n'));
