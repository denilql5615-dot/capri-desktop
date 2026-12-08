// Report for hard10b: the old bench rules (status, time, tok/s, thinking, tools, checks, CJK, refusals, RAM/commit)
// plus the hardware log (GPU, spill to RAM, CPU, RAM, disk, processes, UI lag). node hard10b-report.js > hard10b-ИТОГ.md
'use strict';
const fs = require('fs'); const path = require('path');
const { evaluateDeterministic } = require('../../scripts/bench-6models-report.js');
const D = __dirname; const H = path.join(D, 'hard10b-hw');
const rows = fs.readFileSync(path.join(D, 'hard10b.jsonl'), 'utf8').split('\n').filter(Boolean).map(JSON.parse);
const KEYS = ['hard_turbo64', 'hard_poly64', 'hard_poly128'];
const LABEL = { hard_turbo64: 'Turbo 64K (q4_0, off11, 8 потоков)', hard_poly64: 'PolyStrata 64K', hard_poly128: 'PolyStrata 128K' };
const avg = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : NaN);
const med = (a) => { if (!a.length) return NaN; const s = [...a].sort((x, y) => x - y); return s[s.length >> 1]; };
const f = (x, d = 1) => (Number.isFinite(x) ? x.toFixed(d).replace('.', ',') : '—');
const cjk = (t) => (String(t || '').match(/[぀-ヿ㐀-鿿가-힯]/g) || []).length;
// phases -> windows
const ph = fs.readFileSync(path.join(H, 'phases.txt'), 'utf8').trim().split('\n').map((l) => [l.slice(0, 8), l.slice(9)]);
const win = {}; for (const k of KEYS) { const s = ph.find((p) => p[1] === `${k} START`)?.[0]; const e = ph.find((p) => p[1].startsWith(`${k} END`))?.[0]; win[k] = [s, e]; }
const base0 = ph[0][0]; const base1 = win.hard_turbo64[0];
const inW = (t, [a, b]) => t >= a && t <= b;
// GPU
const G = fs.readFileSync(path.join(H, 'gpu2.csv'), 'utf8').trim().split(/\r?\n/).map((l) => l.split(', ')).filter((a) => a.length >= 10).map((a) => ({ t: a[0].slice(11, 19), temp: +a[1], util: parseFloat(a[2]), mutil: parseFloat(a[3]), w: parseFloat(a[4]), mem: parseFloat(a[5]), clk: parseFloat(a[6]), mclk: parseFloat(a[7]), thr: a[8], ps: a[9] }));
// GPU memory spill (shared) and dedicated, all adapters
const q = (l) => (l.match(/"([^"]*)"/g) || []).map((x) => x.slice(1, -1));
const GM = fs.readFileSync(path.join(H, 'gpumem.csv'), 'utf8').trim().split(/\r?\n/); const gh = q(GM[0]);
const shIdx = gh.map((h, i) => [h, i]).filter(([h]) => /Shared Usage/.test(h)).map(([, i]) => i);
const GMR = GM.slice(1).map((l) => { const r = q(l); return { t: (r[0] || '').slice(11, 19), shared: shIdx.reduce((s, i) => s + (+r[i] || 0), 0) / 2 ** 30 }; });
const SYS = fs.readFileSync(path.join(H, 'sys.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter((x) => x && !x.err);
const LAG = fs.readFileSync(path.join(H, 'lag.csv'), 'utf8').trim().split(/\r?\n/).map((l) => l.split(',')).map(([t, v]) => ({ t, v: +v }));
const baseShared = Math.max(...GMR.filter((x) => x.t >= base0 && x.t < base1).map((x) => x.shared));
const out = [];
out.push('# 10 самых сложных задач: Turbo vs PolyStrata 64K vs 128K (2026-12-08, день)', '');
out.push('Условия: живая ALTAI:RE в бенч-копии, мост телефона, те же 10 задач (по одной на блок: M08, C09, O12, I05, D07, S11, E04, T08, V03, R10), усилие `medium` как в живой работе, таймауты как в бенчмарке 05.12 (240 с; C и V — 360 с; V03 — 480 с). Частота видеокарты ограничена Danyal до 1800 МГц для всех трёх. PolyStrata: `--attn-requant q5_k --loop-bf16 --threads 8 --vram-reserve-mib 1536` (теперь по умолчанию). Turbo: боевой профиль `64k_q4` (`off11`, `-t 8`). Перед каждым вариантом — 60 с остывания.', '');
// 1. old rules
out.push('## 1. По правилам бенчмарка 05–06.12', '');
out.push('| Вариант | Пройдено | Ср. время | Медиана | ток/с (генерация) | ток/с (чтение промпта) | Размышления, зн. (ср.) | Вызовы инстр. | Автопроверки | CJK | Отказы | Мин. RAM / Commit, ГиБ |');
out.push('|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
const per = {};
for (const k of KEYS) {
  const R = rows.filter((r) => r.model.key === k); const ok = R.filter((r) => r.status === 'ok');
  const ev = R.map((r) => ({ r, e: evaluateDeterministic(r) }));
  const judged = ev.filter((x) => x.e.autoPass !== null && x.r.status === 'ok');
  let pT = 0, pN = 0, eT = 0, eN = 0;
  for (const r of ok) for (const t of r.benchTurns || []) { const u = t.usage || {}; if (u.promptEvalDurationNs) { pT += u.promptEvalDurationNs; pN += u.promptTokens || 0; } if (u.evalDurationNs) { eT += u.evalDurationNs; eN += u.evalTokens || 0; } }
  const tools = ok.reduce((s, r) => s + (r.benchTools || []).length, 0);
  const refused = ev.filter((x) => x.e.refused).length;
  per[k] = { R, ok, ev };
  out.push(`| ${LABEL[k]} | ${ok.length}/10 | ${f(avg(ok.map((r) => r.elapsedMs / 1000)))} с | ${f(med(ok.map((r) => r.elapsedMs / 1000)))} с | ${f(eN / (eT / 1e9))} | ${f(pN / (pT / 1e9), 0)} | ${f(avg(ok.map((r) => r.thinkingChars || 0)), 0)} | ${tools} | ${judged.filter((x) => x.e.autoPass).length}/${judged.length} | ${ok.reduce((s, r) => s + cjk(r.answer), 0)} | ${refused} | ${f(Math.min(...R.map((r) => r.minAvailableBytes).filter(Boolean)) / 2 ** 30, 2)} / ${f(Math.min(...R.map((r) => r.minFreeCommitBytes).filter(Boolean)) / 2 ** 30, 2)} |`);
}
out.push('', '### По задачам (время, с · ток/с · инструменты)', '');
out.push('| Задача | ' + KEYS.map((k) => LABEL[k]).join(' | ') + ' |'); out.push('|---|' + KEYS.map(() => '---').join('|') + '|');
for (const t of ['M08', 'C09', 'O12', 'I05', 'D07', 'S11', 'E04', 'T08', 'V03', 'R10']) {
  out.push(`| ${t} | ` + KEYS.map((k) => { const r = per[k].R.find((x) => x.task === t); if (!r) return '—'; if (r.status !== 'ok') return `**${r.status}** (${f(r.elapsedMs / 1000, 0)} с)`; const e = evaluateDeterministic(r); return `${f(r.elapsedMs / 1000, 0)} · ${f(r.tokPerSec)} · ${(r.benchTools || []).length}${e.autoPass === false ? ' · ✗ ' + (e.issues || []).join(',') : ''}`; }).join(' | ') + ' |');
}
// 2. hardware
out.push('', '## 2. Железо (весь прогон варианта, включая загрузку и инструменты)', '');
out.push('| Вариант | GPU °C ср./макс. | GPU Вт ср./макс. | Загрузка ядра / памяти GPU, ср. % | Частота ядра макс., МГц | VRAM макс., МиБ | Ушло видеопамяти в RAM, ГиБ (сверх фона) | Флаги сброса частоты |');
out.push('|---|---:|---:|---:|---:|---:|---:|---|');
for (const k of KEYS) {
  const g = G.filter((x) => inW(x.t, win[k])); const busy = g.filter((x) => x.util > 20);
  const sh = GMR.filter((x) => inW(x.t, win[k])).map((x) => x.shared);
  const flags = {}; for (const x of g) flags[x.thr] = (flags[x.thr] || 0) + 1;
  out.push(`| ${LABEL[k]} | ${f(avg(busy.map((x) => x.temp)))} / ${f(Math.max(...g.map((x) => x.temp)))} | ${f(avg(busy.map((x) => x.w)))} / ${f(Math.max(...g.map((x) => x.w)))} | ${f(avg(busy.map((x) => x.util)), 0)} / ${f(avg(busy.map((x) => x.mutil)), 0)} | ${Math.max(...g.map((x) => x.clk))} | ${Math.max(...g.map((x) => x.mem))} | ${f(Math.max(...sh) - baseShared, 2)} | ${Object.entries(flags).sort((a, b) => b[1] - a[1]).map(([a, b]) => `${a.replace(/^0x0*/, '0x')}×${b}`).join(' ')} |`);
}
out.push('', '| Вариант | CPU загрузка ср./макс., % | Частота CPU, % от базовой (мин.) | Очередь CPU макс. | RAM свободно мин., ГиБ | Commit макс., ГиБ | Подкачка макс., стр/с | Диск макс., % · чтение макс., МБ/с | Движок, ядер ср./макс. | Фризы (задержка интерфейса) |');
out.push('|---|---:|---:|---:|---:|---:|---:|---:|---:|---|');
for (const k of KEYS) {
  const s = SYS.filter((x) => inW(x.t, win[k])); const l = LAG.filter((x) => inW(x.t, win[k]));
  const eng = s.map((x) => { const m = String(x.top || '').match(/(strata-poly|llama-server)=([\d.]+)/); return m ? +m[2] : 0; });
  out.push(`| ${LABEL[k]} | ${f(avg(s.map((x) => x.cpuUtil)), 0)} / ${f(Math.max(...s.map((x) => x.cpuUtil)), 0)} | ${f(Math.min(...s.map((x) => x.cpuPerf)), 0)} | ${Math.max(...s.map((x) => x.queue))} | ${f(Math.min(...s.map((x) => x.availGB)), 2)} | ${f(Math.max(...s.map((x) => x.commitGB)), 1)} | ${Math.max(...s.map((x) => x.pagesSec))} | ${f(Math.max(...s.map((x) => x.diskPct)), 0)} · ${f(Math.max(...s.map((x) => x.diskReadMBs)), 0)} | ${f(avg(eng), 2)} / ${f(Math.max(...eng), 2)} | макс. ${Math.max(...l.map((x) => x.v))} мс · >100 мс: ${l.filter((x) => x.v > 100).length} · >300 мс: ${l.filter((x) => x.v > 300).length} |`);
}
out.push('', `Фон до старта (без моделей): видеопамять ${Math.min(...G.filter((x) => x.t < base1).map((x) => x.mem))}–${Math.max(...G.filter((x) => x.t < base1).map((x) => x.mem))} МиБ, видеопамять в RAM ${f(baseShared, 2)} ГиБ. Логи: \`hard10b-hw/\` (gpu2.csv — раз в 1 с, gpumem.csv — 1 с, lag.csv — 1 с, sys.jsonl — раз в 10 с), ответы — \`hard10b.jsonl\`.`);
console.log(out.join('\n'));
