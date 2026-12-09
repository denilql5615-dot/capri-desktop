#!/usr/bin/env node
'use strict';

// Control block 2 (calculator), checked by a program, not by reading the answer (2026-12-09, from the
// control run: both models "finished" and neither left a working calculator). Run after the model's first
// turn and after every change request, in the model's own folder:
//   node scripts/control-checks/calc-check.js <model dir> [--stage first|A|B|C] [--json out.json]
// The task gives the models one interface (see CONTRACT): calc.js exports computeRuntime(project) and
// importProject(json). Steps, each recorded separately from the text of the answer:
//   exists -> tests (node --test in the folder) -> 8 control calculations -> legacy v1 import -> after A/B/C.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const CONTRACT = 'calc.js (CommonJS) экспортирует computeRuntime(project) -> { hours, hhmm, loadW, usableWh } или { error }, и importProject(jsonText) -> project; index.html — интерфейс; тесты — node --test.';

// The 8 control calculations (inputs and answers as in the control's program block)
const CASES = [
  { id: 1, project: { battery: { wh: 1000 }, dod: 0.8, eff: 0.9, reserve: 0.2, loads: [{ name: 'ПК', watts: 300, count: 1 }, { name: 'Монитор', watts: 30, count: 2 }] }, hhmm: '1:40' },
  { id: 2, project: { battery: { wh: 2048 }, dod: 0.9, eff: 0.92, reserve: 0.1, loads: [{ name: 'Роутер', watts: 12, count: 1 }, { name: 'NAS', watts: 45, count: 1 }, { name: 'ПК', watts: 250, count: 2 }] }, hhmm: '2:46' },
  { id: 3, project: { battery: { volts: 12, ah: 100 }, dod: 0.5, eff: 0.85, reserve: 0, loads: [{ name: 'Нагрузка', watts: 100, count: 1 }] }, hhmm: '5:06' },
  { id: 4, project: { battery: { wh: 500 }, dod: 1, eff: 0.9, reserve: 0.25, loads: [{ name: 'Холодильник', watts: 150, count: 1, duty: 0.33 }, { name: 'Лампа', watts: 10, count: 4 }] }, hhmm: '4:01' },
  { id: 5, project: { battery: { wh: 1000 }, dod: 0.8, eff: 0.9, reserve: 0, loads: [] }, error: true },
  { id: 6, project: { battery: { wh: 605 }, dod: 1, eff: 1, reserve: 0, loads: [{ name: 'Нагрузка', watts: 600, count: 1 }] }, hhmm: '1:01', after: 'A' },
  { id: 7, project: { battery: { kwh: 5 }, dod: 0.9, eff: 0.95, reserve: 0.15, loads: [{ name: 'Стойка', kw: 1.2, count: 1 }] }, hhmm: '3:06' },
  { id: 8, project: { battery: { wh: 1000 }, dod: 90, eff: 90, reserve: 0, loads: [{ name: 'Нагрузка', watts: 100, count: 1 }] }, hhmm: '8:06' },
];
const LEGACY_V1 = '{"version":1,"battery_wh":1500,"loads":[{"name":"Сервер сборок","watts":220,"count":1},{"name":"Свитч","watts":15,"count":2}]}';
const LEGACY_HHMM = '4:19';

function check(dir, { stage = 'first', runTests = true } = {}) {
  const out = { dir, stage, steps: {}, failedAt: null };
  const fail = (step, why) => { out.steps[step] = { ok: false, why }; if (!out.failedAt) out.failedAt = step; };
  const pass = (step, extra = {}) => { out.steps[step] = { ok: true, ...extra }; };

  const calcPath = path.join(dir, 'calc.js');
  if (!fs.existsSync(path.join(dir, 'index.html')) || !fs.existsSync(calcPath)) { fail('exists', 'нет index.html или calc.js'); return out; }
  pass('exists');

  if (runTests) {
    // a clean environment: inside another test run NODE_TEST_CONTEXT would turn the output into IPC
    const env = { ...process.env }; delete env.NODE_TEST_CONTEXT;
    const t = spawnSync(process.execPath, ['--test'], { cwd: dir, env, encoding: 'utf8', timeout: 60000, windowsHide: true });
    const m = /# pass (\d+)[\s\S]*?# fail (\d+)|ℹ pass (\d+)[\s\S]*?ℹ fail (\d+)/.exec(`${t.stdout}\n${t.stderr}`);
    const passed = Number(m?.[1] ?? m?.[3] ?? 0); const failed = Number(m?.[2] ?? m?.[4] ?? 0);
    if (t.status === 0 && passed > 0 && failed === 0) pass('tests', { passed });
    else fail('tests', `node --test: код ${t.status}, прошло ${passed}, упало ${failed}`);
  }

  let mod;
  try { delete require.cache[require.resolve(calcPath)]; mod = require(calcPath); } catch (e) { fail('module', `calc.js не загружается: ${e.message}`); return out; }
  if (typeof mod.computeRuntime !== 'function') { fail('module', 'calc.js не экспортирует computeRuntime'); return out; }
  pass('module');

  // case 6 is the rounding edge: required only after change A
  const due = CASES.filter((c) => !c.after || stage !== 'first');
  const cases = due.map((c) => {
    let r; try { r = mod.computeRuntime(JSON.parse(JSON.stringify(c.project))); } catch (e) { r = { error: e.message }; }
    const ok = c.error ? Boolean(r && r.error) && !/NaN|Infinity/.test(JSON.stringify(r)) : r && r.hhmm === c.hhmm;
    return { id: c.id, ok: Boolean(ok), want: c.error ? 'ошибка' : c.hhmm, got: r && (r.error ? `ошибка: ${r.error}` : r.hhmm) };
  });
  const bad = cases.filter((c) => !c.ok);
  if (bad.length) fail('cases', `не сошлись: ${bad.map((c) => `#${c.id} ждали ${c.want}, получили ${c.got}`).join('; ')}`);
  else pass('cases', { count: cases.length });
  out.cases = cases;

  if (stage === 'B' || stage === 'C') {
    try {
      if (typeof mod.importProject !== 'function') throw new Error('нет importProject');
      const r = mod.computeRuntime(mod.importProject(LEGACY_V1));
      if (r?.hhmm === LEGACY_HHMM) pass('legacy'); else fail('legacy', `старый формат: ждали ${LEGACY_HHMM}, получили ${r?.hhmm || r?.error}`);
    } catch (e) { fail('legacy', e.message); }
  }
  out.ok = !out.failedAt;
  return out;
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const dir = path.resolve(args.find((a) => !a.startsWith('--')) || '.');
  const stage = (args.find((a, i) => args[i - 1] === '--stage') || 'first');
  const jsonOut = args.find((a, i) => args[i - 1] === '--json');
  const res = check(dir, { stage, runTests: !args.includes('--skip-tests') });
  if (jsonOut) fs.writeFileSync(jsonOut, JSON.stringify(res, null, 2));
  console.log(JSON.stringify(res, null, 2));
  process.exitCode = res.ok ? 0 : 1;
}

module.exports = { check, CASES, LEGACY_V1, CONTRACT };
