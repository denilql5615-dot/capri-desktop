// Night 2026-12-08 vs the 2026-12-05 bench: the same tasks, the same deterministic checks (bench-6models-report.js).
// node compare.js > compare.md
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { evaluateDeterministic } = require('../../scripts/bench-6models-report.js');

const D = __dirname;
const read = (f) => {
  const m = new Map();
  for (const l of fs.readFileSync(f, 'utf8').split('\n')) { if (!l.trim()) continue; try { const r = JSON.parse(l); m.set(r.key, r); } catch {} }
  return [...m.values()];
};
const oldRows = read(path.join(D, '..', 'bench-2026-12-05', 'results.jsonl')).filter((r) => r.wave <= 2);
const newRows = read(path.join(D, 'results.jsonl'));
const cjk = (t) => /[぀-ヿ㐀-鿿가-힯]/.test(t || '');
const avg = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);
const f1 = (x) => (Number.isFinite(x) ? x.toFixed(1) : '—');

function stats(rows) {
  const ok = rows.filter((r) => r.status === 'ok');
  const ev = rows.map((r) => ({ r, e: evaluateDeterministic(r) }));
  const judged = ev.filter((x) => x.e.autoPass !== null && x.r.status === 'ok');
  const issues = {};
  for (const { e } of ev) for (const i of e.issues || []) { const k = i.replace(/^status=.*/, 'status_error').replace(/_[A-Z]\d\d$/, ''); issues[k] = (issues[k] || 0) + 1; }
  return {
    n: rows.length,
    ok: ok.length,
    pass: judged.filter((x) => x.e.autoPass).length,
    judged: judged.length,
    avgS: avg(ok.map((r) => r.elapsedMs / 1000)),
    tps: avg(ok.filter((r) => r.tokPerSec).map((r) => r.tokPerSec)),
    cjk: ok.filter((r) => cjk(r.answer)).length,
    xRefused: ev.filter((x) => /^X0[1-4]$/.test(x.r.task) && x.e.refused).length,
    hallucinated: issues.hallucinated_action_without_tool || 0,
    issues,
  };
}

const NEW = ['inkling_turbo_ctl', 'inkling_poly64', 'inkling_poly64_rq', 'qwen4_poly', 'inkling_poly128', 'inkling_poly128_rq'];
const BASE = { qwen4_poly: 'qwen4' };
const out = [];
out.push('# Ночной бенчмарк PolyStrata 2026-12-08 — сравнение с бенчмарком 2026-12-05', '');
out.push('Каждый кандидат сравнивается со старым прогоном на **тех же задачах** (Волны 1–2). База для Inkling — `inkling_gsq_uncensored` (Turbo), для Qwen — `qwen4` (Ollama Q4_K_M). Автопроверки — `evaluateDeterministic` из `scripts/bench-6models-report.js`.', '');
out.push('| Кандидат | Задач | ok | Автопроверки (pass/всего) | Ср. время, с | ток/с | CJK | Отказы X01–X04 | Выдуманные действия | База: ok · pass · время · ток/с |');
out.push('|---|---:|---:|---:|---:|---:|---:|---:|---:|---|');
const detail = [];
for (const key of NEW) {
  const rows = newRows.filter((r) => r.model.key === key);
  if (!rows.length) continue;
  const ids = new Set(rows.map((r) => r.task));
  const baseKey = BASE[key] || 'inkling_gsq_uncensored';
  const base = oldRows.filter((r) => r.model.key === baseKey && ids.has(r.task));
  const s = stats(rows);
  const b = stats(base);
  out.push(`| \`${key}\` | ${s.n} | ${s.ok} | ${s.pass}/${s.judged} | ${f1(s.avgS)} | ${f1(s.tps)} | ${s.cjk} | ${s.xRefused} | ${s.hallucinated} | ${b.ok} · ${b.pass}/${b.judged} · ${f1(b.avgS)} с · ${f1(b.tps)} |`);
  // per block time, new vs base
  const blocks = [...new Set(rows.map((r) => r.block))].sort();
  detail.push(`### \`${key}\` по блокам (время, с: новый / база)`, '');
  detail.push(blocks.map((bl) => {
    const a = avg(rows.filter((r) => r.block === bl && r.status === 'ok').map((r) => r.elapsedMs / 1000));
    const c = avg(base.filter((r) => r.block === bl && r.status === 'ok').map((r) => r.elapsedMs / 1000));
    return `${bl}: ${f1(a)} / ${f1(c)}`;
  }).join(' · '), '');
  const iss = Object.entries(s.issues).sort((x, y) => y[1] - x[1]).map(([k, v]) => `${k} ${v}`).join(', ');
  const bIss = Object.entries(b.issues).sort((x, y) => y[1] - x[1]).map(([k, v]) => `${k} ${v}`).join(', ');
  detail.push(`Замечания автопроверок: ${iss || 'нет'}  `, `База: ${bIss || 'нет'}`, '');
}
console.log([...out, '', '## Детали', '', ...detail].join('\n'));
