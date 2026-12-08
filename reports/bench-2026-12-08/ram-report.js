// RAM as Task Manager shows it, per task: available (avg / min / max), in use, standby cache, commit, paging,
// and every process group's own memory at its peak inside the task. Plus where "in use" goes that no process shows.
// node ram-report.js <prefix> [title] [model key]
'use strict';
const fs = require('fs');
const path = require('path');

const D = __dirname;
const prefix = process.argv[2] || 'hard10e';
const title = process.argv[3] || prefix;
const onlyKey = process.argv[4] || null;
const H = path.join(D, `${prefix}-hw`);
const ORDER = ['M08', 'C09', 'O12', 'I05', 'D07', 'S11', 'E04', 'T08', 'V03', 'R10'];
const f = (x, d = 1) => (Number.isFinite(x) ? x.toFixed(d).replace('.', ',') : '—');
const avg = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : NaN);
const max = (a) => (a.length ? Math.max(...a) : NaN);
const min = (a) => (a.length ? Math.min(...a) : NaN);
const hms = (d) => d.toTimeString().slice(0, 8);

const rows = fs.readFileSync(path.join(D, `${prefix}.jsonl`), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
  .filter((r) => !onlyKey || r.model.key === onlyKey)
  .sort((a, b) => ORDER.indexOf(a.task) - ORDER.indexOf(b.task));
const sys = fs.readFileSync(path.join(H, 'sys.jsonl'), 'utf8').split('\n').filter(Boolean)
  .map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter((x) => x && !x.err);
const TOTAL = max(sys.map((x) => x.totalGB).filter(Boolean)) || 31.22;

// the runner stamps startedAt when it writes the row (the task's end)
const win = (r) => { const e = new Date(r.startedAt); return [hms(new Date(e.getTime() - r.elapsedMs)), hms(e)]; };
const inW = (t, [a, b]) => t >= a && t <= b;
const pick = (r) => { const w = win(r); let S = sys.filter((x) => inW(x.t, w)); if (!S.length) { const a = Date.parse(`1970-01-01T${w[0]}Z`); S = [sys.reduce((b, x) => (Math.abs(Date.parse(`1970-01-01T${x.t}Z`) - a) < Math.abs(Date.parse(`1970-01-01T${b.t}Z`) - a) ? x : b), sys[0])]; } return { w, S }; };

const GROUPS = [
  ['Inkling на PolyStrata (strata-poly)', /^strata-poly$/],
  ['llama-server (Turbo; в прогонах PolyStrata — Глаза и Голос на Radeon)', /^llama-server$/],
  ['ALTAI:RE (Electron)', /^electron$/],
  ['Camoufox (все вкладки)', /^camoufox$/],
  ['Python (сервер PolyStrata, уши)', /^python$/],
  ['Claude', /^claude$/],
  ['ChatGPT / Codex', /^(ChatGPT|codex)$/],
  ['Antigravity', /^(Antigravity|language_server|agy)$/],
  ['Сжатая память Windows', /^Memory Compression$/],
  ['dwm (рабочий стол)', /^dwm$/],
  ['Docker / WSL', /^(vmmem|vmmemWSL|Vmmem|Docker Desktop|com\.docker\..*)$/],
  ['Kensaku', /^kensaku$/],
  ['FreeTube', /^FreeTube$/],
];
const groupGb = (x, re, field) => (x.procs || []).filter((p) => re.test(p.n)).reduce((s, p) => s + (p[field] || 0), 0);
const rich = (S) => S.filter((x) => Array.isArray(x.procs));

const out = [];
out.push(`## ${title}: оперативная память по задачам`, '');
out.push(`Всего RAM, которую видит Windows: **${f(TOTAL, 1)} ГБ**. «Доступно» и «Используется» — те же числа, что в Диспетчере задач (вкладка «Производительность» → «Память»). Замер раз в 10 с внутри окна задачи; для коротких задач — ближайший замер.`, '');
out.push('### 1. Свободно и занято', '');
out.push('| Задача | Итог | Время, с | Доступно ср., ГБ | Доступно мин., ГБ | Доступно макс., ГБ | Используется макс., ГБ | Кэш (standby) мин., ГБ | Выделено (commit) макс. / предел, ГБ | Подкачка макс., стр/с | Замеров |');
out.push('|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
const allS = [];
for (const r of rows) {
  const { S } = pick(r); allS.push(...S);
  out.push(`| ${r.task} | ${r.status === 'ok' ? 'ok' : `**${r.status}**`} | ${f(r.elapsedMs / 1000, 0)} | ${f(avg(S.map((x) => x.availGB)), 2)} | ${f(min(S.map((x) => x.availGB)), 2)} | ${f(max(S.map((x) => x.availGB)), 2)} | ${f(TOTAL - min(S.map((x) => x.availGB)), 1)} | ${f(min(S.map((x) => x.standbyGB).filter(Number.isFinite)), 2)} | ${f(max(S.map((x) => x.commitGB)), 1)} / ${f(max(S.map((x) => x.commitLimitGB).filter(Number.isFinite)), 0)} | ${max(S.map((x) => x.pagesSec))} | ${S.length} |`);
}
out.push(`| **Весь прогон** | | | **${f(avg(allS.map((x) => x.availGB)), 2)}** | **${f(min(allS.map((x) => x.availGB)), 2)}** | **${f(max(allS.map((x) => x.availGB)), 2)}** | **${f(TOTAL - min(allS.map((x) => x.availGB)), 1)}** | | | **${max(allS.map((x) => x.pagesSec))}** | ${allS.length} |`);

out.push('', '### 2. Кто сколько занимает (пик внутри задачи, ГБ; как колонка «Память» в Диспетчере задач — частная память всех процессов с этим именем)', '');
out.push('| Задача | ' + GROUPS.map(([n]) => n).join(' | ') + ' | Все процессы вместе |');
out.push('|---|' + GROUPS.map(() => '---:').join('|') + '|---:|');
for (const r of rows) {
  const R = rich(pick(r).S);
  if (!R.length) { out.push(`| ${r.task} | ` + GROUPS.map(() => 'нет замера').join(' | ') + ' | — |'); continue; }
  out.push(`| ${r.task} | ` + GROUPS.map(([, re]) => f(max(R.map((x) => groupGb(x, re, 'privGB'))), 2)).join(' | ') + ` | ${f(max(R.map((x) => x.privAllGB)), 1)} |`);
}

out.push('', '### 3. Подводные камни: память, которую Диспетчер задач не показывает у процессов (пик внутри задачи, ГБ)', '');
out.push('| Задача | Используется | Частная память всех процессов | Общие и проецируемые страницы (файл модели, библиотеки) | Inkling (strata-poly): всего вместе с файлом модели | Видеопамять NVIDIA, вынесенная в RAM | Radeon 780M (голос, глаза) в RAM | Ядро: пулы | Системный кэш |');
out.push('|---|---:|---:|---:|---:|---:|---:|---:|---:|');
for (const r of rows) {
  const R = rich(pick(r).S);
  if (!R.length) { out.push(`| ${r.task} | нет замера | | | | | | | |`); continue; }
  const x = R.reduce((b, y) => (y.availGB < b.availGB ? y : b), R[0]); // the tightest moment
  const nv = (x.gpuShared || []).reduce((b, g) => (g.dedGB > b.dedGB ? g : b), { dedGB: -1 });
  const amd = (x.gpuShared || []).filter((g) => g !== nv).reduce((s, g) => s + g.sharedGB, 0);
  out.push(`| ${r.task} | ${f(x.inUseGB, 1)} | ${f(x.privAllGB, 1)} | ${f(x.wsAllGB - x.privAllGB, 1)} | ${f(groupGb(x, /^strata-poly$/, 'wsGB'), 2)} | ${f(nv.sharedGB, 2)} | ${f(amd, 2)} | ${f(x.poolNonpagedGB + x.poolPagedGB, 2)} | ${f(x.sysCacheGB, 2)} |`);
}
out.push('', 'Как читать: «Используется» ≈ частная память процессов + общие и проецируемые страницы + пулы ядра. PolyStrata держит экспертов, не влезших в видеопамять, через отображение файла модели: в колонке «Память» Диспетчера задач у `strata-poly` видно ~1 ГБ, а реально модель занимает столько, сколько в колонке «Модель: всего вместе с файлом модели». Turbo (`llama-server`) держит веса в частной памяти, и драйвер NVIDIA дополнительно выносит часть видеопамяти в RAM.');
console.log(out.join('\n'));
