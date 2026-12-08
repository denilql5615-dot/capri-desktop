// Night bench check: per candidate ok/err, avg time, tok/s, busy/errors; last log lines.
const fs = require('fs'); const D = __dirname;
const rows = fs.existsSync(D + '/results.jsonl') ? fs.readFileSync(D + '/results.jsonl', 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean) : [];
const last = new Map(); for (const r of rows) last.set(r.key, r);
const by = {};
for (const r of last.values()) { const k = r.model.key; const b = (by[k] ||= { ok: 0, err: 0, t: 0, tps: [], cjk: 0, errs: [] });
  if (r.status === 'ok') { b.ok++; b.t += r.elapsedMs; if (r.tokPerSec) b.tps.push(r.tokPerSec); if (/[\u3400-\u9fff]/.test(r.answer || '')) b.cjk++; } else { b.err++; b.errs.push(`${r.task}:${(r.error || '').slice(0, 60)}`); } }
for (const [k, b] of Object.entries(by)) console.log(`${k}: ok ${b.ok} err ${b.err} avg ${(b.t / Math.max(1, b.ok) / 1000).toFixed(1)}s tps ${(b.tps.reduce((a, x) => a + x, 0) / Math.max(1, b.tps.length)).toFixed(1)} cjk ${b.cjk}${b.errs.length ? ' | ' + b.errs.slice(-3).join(' ; ') : ''}`);
console.log('status', fs.existsSync(D + '/night-status.json') ? fs.readFileSync(D + '/night-status.json', 'utf8').replace(/\s+/g, ' ') : '-');
console.log(fs.readFileSync(D + '/night.log', 'utf8').trim().split('\n').slice(-3).join('\n'));
