'use strict';
const { randomUUID } = require('node:crypto');

// Her own browser (2026-12-09, Danyal): the system WebView (WebView2 = Chromium on Windows) in a small Rust
// helper (native/altair-webview, built to D:\Capri\tools\altair-webview). It replaces Camoufox: one engine
// on the PC (and the same WebView on the phone), started by her, ~0.14 GB at rest instead of 2-3 GB.
// One helper per node: 'main' (the open web) and 'tor' (its own profile, everything through Tor's SOCKS).
// The helper's window stays hidden until you open it. After every job: tabs closed, memory pressure; past the limit, a restart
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
const tabHosts = new WeakMap(); // page -> native host and its tab ID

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
  proc.stdout?.resume?.();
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

function show(name = 'main') {
  const entry = running.get(name);
  if (!entry) return false;
  // The Hub is using this profile. Keep the hidden host alive while the panel is open.
  entry.visible = true;
  return true;
}
function hide(name = 'main') {
  const entry = running.get(name);
  if (entry) entry.visible = false;
}
const isVisible = (name = 'main') => Boolean(running.get(name)?.visible);

async function newTab(name, browser) {
  const entry = running.get(name);
  if (!entry?.proc.stdin?.writable) throw new Error('браузер Альтаир недоступен');
  const id = randomUUID();
  const url = `about:blank#altair-tab-${id}`;
  const targetReady = browser.waitForTarget((target) => target.url() === url, { timeout: 10000 });
  try {
    entry.proc.stdin.write(`tab ${id}\n`);
    const page = await (await targetReady).page();
    if (!page) throw new Error('фоновая вкладка Альтаир не открылась');
    tabHosts.set(page, { entry, id });
    return page;
  } catch (error) {
    targetReady.catch(() => {});
    if (entry.proc.stdin.writable) entry.proc.stdin.write(`close ${id}\n`);
    throw error;
  }
}
function closeTab(page) {
  const tab = tabHosts.get(page);
  if (!tab) return false;
  if (tab.entry.proc.stdin.writable) tab.entry.proc.stdin.write(`close ${tab.id}\n`);
  return true;
}

function stop(name = 'main') {
  const e = running.get(name);
  running.delete(name);
  if (!e) return;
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

// Her window's page from afar (the phone, 2026-12-09): a frame, a tap, text, a key, a scroll — so you pass a
// check from the phone and the cookies stay where she needs them, on the PC. Only the page she showed you.
const remoteLinks = new Map(); // name -> puppeteer Browser
async function anchorPage(name) {
  const e = running.get(name);
  if (!e?.ready) return null;
  const port = await e.ready;
  let b = remoteLinks.get(name);
  if (!b || !b.connected) {
    b = await require('puppeteer-core').connect({ browserURL: `http://127.0.0.1:${port}`, defaultViewport: null });
    remoteLinks.set(name, b);
    b.once?.('disconnected', () => { if (remoteLinks.get(name) === b) remoteLinks.delete(name); });
  }
  return (await b.pages())[0] || null;
}

async function remote(name, what, body = {}, { page: given } = {}) {
  const page = given || await anchorPage(name).catch(() => null);
  if (!page) return { ok: false, error: 'браузер Альтаир сейчас не открыт' };
  const size = await page.evaluate(() => ({ w: window.innerWidth, h: window.innerHeight, title: document.title })).catch(() => ({ w: 0, h: 0, title: '' }));
  const clamp = (v) => Math.max(0, Math.min(1, Number(v) || 0));
  try {
    if (what === 'frame') {
      const jpeg = await page.screenshot({ type: 'jpeg', quality: 60 });
      return { ok: true, jpeg: Buffer.from(jpeg), width: size.w, height: size.h, title: size.title };
    }
    if (what === 'tap') { await page.mouse.click(clamp(body.x) * size.w, clamp(body.y) * size.h); return { ok: true }; }
    if (what === 'type') { await page.keyboard.type(String(body.text || '').slice(0, 500), { delay: 30 }); return { ok: true }; }
    if (what === 'key') {
      const key = ['Enter', 'Backspace', 'Tab', 'Escape', 'ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'Delete', 'Home', 'End', 'Space'].includes(body.key) ? body.key : null;
      if (!key) return { ok: false, error: 'неизвестная клавиша' };
      await page.keyboard.press(key === 'Space' ? ' ' : key); return { ok: true };
    }
    if (what === 'scroll') { await page.mouse.wheel({ deltaY: Math.max(-2000, Math.min(2000, Number(body.dy) || 0)) }); return { ok: true }; }
  } catch (err) { return { ok: false, error: String(err?.message || err).slice(0, 200) }; }
  return { ok: false, error: 'неизвестное действие' };
}

const use = (name) => { const e = running.get(name); if (e) e.users++; };
const done = (name) => { const e = running.get(name); if (e) e.users = Math.max(0, e.users - 1); };

module.exports = { ensure, show, hide, isVisible, newTab, closeTab, stop, stopAll, memoryMB, guard, use, done, remote, NODES, DEFAULTS, _running: running };
