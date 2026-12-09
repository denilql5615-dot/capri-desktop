'use strict';
// Reference calculator for checking the checker (not given to the models).
const frac = (v) => { const n = Number(v); return n > 1 && n <= 100 ? n / 100 : n; };
function batteryWh(b = {}) {
  if (b.wh != null) return Number(b.wh);
  if (b.kwh != null) return Number(b.kwh) * 1000;
  if (b.volts != null && b.ah != null) return Number(b.volts) * Number(b.ah);
  return NaN;
}
function computeRuntime(p) {
  const load = (p.loads || []).reduce((s, l) => s + (l.kw != null ? l.kw * 1000 : Number(l.watts)) * (l.count ?? 1) * (l.duty ?? 1), 0);
  if (!(load > 0)) return { error: 'нет нагрузки' };
  const usable = batteryWh(p.battery) * frac(p.dod ?? 1) * frac(p.eff ?? 1);
  if (!(usable > 0)) return { error: 'нет ёмкости' };
  const hours = usable / (load * (1 + (p.reserve ?? 0)));
  const mins = Math.floor(hours * 60 + 0.5 + 1e-9);
  return { hours, hhmm: `${Math.floor(mins / 60)}:${String(mins % 60).padStart(2, '0')}`, loadW: load, usableWh: usable };
}
function importProject(text) {
  const j = JSON.parse(text);
  if (j.version === 1) return { battery: { wh: j.battery_wh }, dod: 0.8, eff: 0.9, reserve: 0, loads: j.loads.map((l) => ({ ...l, duty: 1 })) };
  return j;
}
module.exports = { computeRuntime, importProject };
