'use strict';

// Her own browser (2026-12-09, Danyal): the system WebView (WebView2 = Chromium on Windows) in a small Rust
// helper (native/altair-webview, built to D:\Capri\tools\altair-webview). It replaces Camoufox: one engine
// on the PC (and the same WebView on the phone), started by her, ~0.14 GB at rest instead of 2-3 GB.
// One helper per node: 'main' (the open web) and 'tor' (its own profile, everything through Tor's SOCKS).
// The helper's window stays hidden; you see it from her hub's browser button, or when she asks you to pass a
// check (a captcha) for her. After every job: tabs closed, memory pressure; past the limit, a restart
// (~1-2 s, the profile and your sign-ins stay).

const path = require('node:path');
const fs = require('node:fs');
const { spawn, execFileSync } = require('node:child_process');

const DEFAULTS = {
  exe: 'D:\\Capri\\tools\\altair-webview\\altair-webview.exe',
  root: 'D:\\Capri\\altair-browser', // profiles live here, never in your browsers
  limitMB: 800, // idle size above which she restarts it after a job (measured: 0.14 GB fresh, 0.9 GB after heavy pages)
};
const NODES = {
  main: { port: 19440, title: 'Браузер Альтаир' },
  tor: { port: 19441, title: 'Браузер Альтаир · Tor', proxy: 'socks5://127.0.0.1:9050' },
};

const running = new Map(); // name -> { proc, port, ready, users }

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const cfgOf = (name, opts = {}) => ({ ...DEFAULTS, ...NODES[name], ...opts });

async function cdpUp(port, fetchImpl = fetch) {
  try { return (await fetchImpl(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1500) })).ok; } catch { return false; }
}

/** Start (or reuse) a node's helper; resolves with its CDP port. */
function ensure(name = 'main', opts = {}, { spawnImpl = spawn, fetchImpl = fetch } = {}) {
  const have = running.get(name);
  if (have?.ready) return have.ready;
  const c = cfgOf(name, opts);
  if (!fs.existsSync(c.exe)) return Promise.reject(new Error(`нет браузера Альтаир: ${c.exe}`));
  const profile = path.join(c.root, name);
  fs.mkdirSync(profile, { recursive: true });
  const proc = spawnImpl(c.exe, [String(c.port), profile, c.proxy || '-', c.title], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  const entry = { proc, port: c.port, users: 0, visible: false };
  running.set(name, entry);
  proc.stdout?.setEncoding?.('utf8');
  proc.stdout?.on?.('data', (d) => { if (/shown/.test(d)) entry.visible = true; if (/hidden/.test(d)) entry.visible = false; });
  proc.on?.('exit', () => { if (running.get(name) === entry) running.delete(name); });
  entry.ready = (async () => {
    for (let i = 0; i < 60; i++) {
      if (await cdpUp(c.port, fetchImpl)) return c.port;
      await wait(250);
    }
    stop(name);
    throw new Error('браузер Альтаир не поднялся за 15 с');
  })();
  return entry.ready;
}

function send(name, line) {
  const e = running.get(name);
  try { e?.proc?.stdin?.write(`${line}\n`); return Boolean(e); } catch { return false; }
}
const show = (name = 'main') => send(name, 'show');
const hide = (name = 'main') => send(name, 'hide');
const isVisible = (name = 'main') => Boolean(running.get(name)?.visible);

function stop(name = 'main') {
  const e = running.get(name);
  running.delete(name);
  if (!e) return;
  send(name, 'quit');
  try { e.proc.stdin?.end?.(); } catch {}
  setTimeout(() => { try { if (e.proc.exitCode == null) execFileSync('taskkill', ['/PID', String(e.proc.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {} }, 3000).unref?.();
}
const stopAll = () => { for (const n of [...running.keys()]) stop(n); };

/** Private memory of a node's helper and all its WebView processes, MB (null when not running). */
function memoryMB(name = 'main', run = (ps) => execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { encoding: 'utf8', windowsHide: true, timeout: 15000 })) {
  const e = running.get(name);
  if (!e?.proc?.pid) return null;
  const ps = `$all=Get-CimInstance Win32_Process; $ids=New-Object System.Collections.Generic.HashSet[int]; [void]$ids.Add(${e.proc.pid}); do { $n=$ids.Count; foreach($p in $all){ if($ids.Contains([int]$p.ParentProcessId)){ [void]$ids.Add([int]$p.ProcessId) } } } while($ids.Count -ne $n); [math]::Round((($all | ? { $ids.Contains([int]$_.ProcessId) } | Measure PrivatePageCount -Sum).Sum)/1MB)`;
  try { return Number(String(run(ps)).trim()) || 0; } catch { return null; }
}

/** After a job, nothing else on it: past the limit and not shown to you, a fresh start (profile kept). */
async function guard(name = 'main', opts = {}, deps = {}) {
  const e = running.get(name);
  if (!e || e.users > 0 || e.visible) return { restarted: false };
  const mb = (deps.memoryMB || memoryMB)(name);
  const limit = cfgOf(name, opts).limitMB;
  if (mb == null || mb <= limit) return { restarted: false, mb };
  stop(name);
  await wait(deps.gapMs ?? 1500);
  await ensure(name, opts, deps);
  return { restarted: true, mb };
}

const use = (name) => { const e = running.get(name); if (e) e.users++; };
const done = (name) => { const e = running.get(name); if (e) e.users = Math.max(0, e.users - 1); };

module.exports = { ensure, show, hide, isVisible, stop, stopAll, memoryMB, guard, use, done, NODES, DEFAULTS, _running: running };
