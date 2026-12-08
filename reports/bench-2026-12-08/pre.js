// Quit live Altair, run the runner's preflight on the bench copy only.
const { spawn, execSync } = require('child_process'); const path = require('path'); const fs = require('fs');
const alive = (img) => { try { return execSync(`tasklist /FI "IMAGENAME eq ${img}" /NH`, { windowsHide: true }).toString().toLowerCase().includes(img); } catch { return false; } };
(async () => {
  try { await fetch('http://127.0.0.1:47823/debug/menu', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ click: 'Выйти' }), signal: AbortSignal.timeout(4000) }); } catch {}
  for (let i = 0; i < 60 && (alive('strata-poly.exe') || alive('electron.exe')); i++) await new Promise((r) => setTimeout(r, 2000));
  console.log('quit electron=' + alive('electron.exe'));
  const mf = path.join(__dirname, '.model-hard10b.json');
  const p = spawn(process.execPath, [path.join(__dirname, '..', '..', 'scripts', 'bench-6models-live.js'), `--models=${mf}`, `--out=${path.join(__dirname, 'preflight.jsonl')}`, '--tasks=E04', '--preflight-only'], { cwd: path.join(__dirname, '..', '..'), env: { ...process.env, CAPRI_INKLING_ENGINE: 'polystrata', CAPRI_POLY_INKLING_PROFILE: '128k', CAPRI_POLY_INKLING_ARGS: '' }, stdio: 'inherit', windowsHide: true });
  p.on('exit', (c) => console.log('exit', c));
})();
