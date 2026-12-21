'use strict';
// Usage: node inkling-host.cjs <code-root>
// Keeps Inkling loaded on PolyStrata (127.0.0.1:18797, RTX) for a latency series, so every call of the
// series talks to a warm engine, as in the working Altair. Stop: create inkling-host.stop next to this file
// (or end the process); the engine is stopped with it. Writes inkling-host.json with its state.
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(process.argv[2] || path.join(__dirname, '..', '..'));
const poly = require(path.join(root, 'src/main/polystrata.js'));
const stateFile = path.join(__dirname, 'inkling-host.json');
const stopFile = path.join(__dirname, 'inkling-host.stop');
const write = (o) => fs.writeFileSync(stateFile, JSON.stringify({ at: new Date().toISOString(), ...o }));
try { fs.unlinkSync(stopFile); } catch {}
poly.setInklingEngine('polystrata');
const t0 = Date.now();
write({ state: 'loading' });
(async () => {
  const r = await poly.ensure({ spec: 'inkling' });
  write({ state: r.ok ? 'ready' : 'failed', loadMs: Date.now() - t0, status: poly.status?.() });
  if (!r.ok) process.exit(1);
  let n = 0;
  const tick = setInterval(async () => {
    // PolyStrata unloads Inkling after 5 idle minutes counted by its module (21.12 run K: it slept before the
    // calls); ensure() on a healthy engine renews that timer, as each turn of the working Altair does
    if (++n % 60 === 0) {
      const again = await poly.ensure({ spec: 'inkling' }).catch(() => ({ ok: false }));
      write({ state: again.ok ? 'ready' : 'failed', renewedAt: new Date().toISOString(), status: poly.status?.() });
    }
    if (fs.existsSync(stopFile)) {
      clearInterval(tick);
      poly.stop('series-end');
      write({ state: 'stopped' });
      setTimeout(() => process.exit(0), 3000);
    }
  }, 1000);
})();
const bye = () => { try { poly.stop('signal'); } catch {} write({ state: 'stopped' }); setTimeout(() => process.exit(0), 2000); };
process.on('SIGINT', bye);
process.on('SIGTERM', bye);
