'use strict';

// Her own browser, for pages a plain download can't read (built by scripts). Any browser on the PC:
// 'auto' follows your Windows default, or a name, or a path to an exe. She takes the FIRST technically
// compatible one, in this order: your choice → your default → the rest found on the PC.
// Two ways to drive it, both through puppeteer-core:
//   1. the engine's own protocol — Chromium over CDP, Gecko (Firefox and forks) over WebDriver BiDi;
//   2. WebDriver BiDi for everything else that speaks it (a Chromium build with CDP shut, a new engine).
// The engine is told by the files next to the exe, not by its name, so a new browser on Chromium or
// Gecko works without a code change. What stays the same whichever browser she sits in:
//   - profile: her own one per browser ("Капри"), never yours; you sign in there yourself, only to
//     services you trust her with; banks, Proton and mail never go in it;
//   - network: no proxy or route of her own, the PC's (all of it through the VPN);
//   - task limits: read only — open, let the scripts run, take the text.
// A human check is not solved and not cut off either: many pass by themselves in a real browser, so she
// waits a little; if it is still there she says so and gives you the link, keeping whatever text she got.

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const webviewNode = require('./webview-node');

const CHALLENGE = /(just a moment|attention required|verify you are human|are you a robot|captcha|turnstile|hcaptcha|recaptcha|altcha|access denied|checking your browser|one moment|please wait|один момент|подождите|подтвердите, что вы не робот|проверка браузера|проверяем|выполняется проверка)/i;
const MUTATION_ACTION_RE = /(?:отправ|опублик|запост|прокоммент|ответить|лайк|нравится|подпис|отпис|вступ|покин|удал|очист|куп|оплат|заказ|корзин|войти|авториз|выход|выйти|submit|send|post|publish|reply|comment|like|follow|unfollow|subscribe|delete|remove|buy|pay|checkout|order|login|sign\s*in|logout)/i;
const SAFE_SEARCH_ACTION_RE = /(?:поиск|найти|искать|search|find|фильтр|filter)/i;

/** Classify a webpage UI interaction as blocked (captcha), confirm (account/send/pay), or safe (read/nav/search). */
function classifyWebActionRisk({ label = '', href = '', kind = 'button', action = 'click' } = {}) {
  const joined = `${label} ${href}`.trim();
  if (CHALLENGE.test(joined)) {
    return { level: 'blocked', reason: 'Проверки «не робот» и капчи не нажимаются автоматически.' };
  }
  if (kind !== 'link' && !SAFE_SEARCH_ACTION_RE.test(label) && MUTATION_ACTION_RE.test(label)) {
    return { level: 'confirm', reason: `Действие на сайте меняет состояние или отправляет данные («${String(label || action).slice(0, 60)}»).` };
  }
  return { level: 'safe', reason: '' };
}

const PF = [process.env.ProgramFiles || 'C:\\Program Files', process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', process.env.LOCALAPPDATA].filter(Boolean);

// where the usual ones live (Windows folders under Program Files / LocalAppData, then Linux)
const KNOWN = [
  { name: 'Firefox', rel: ['Mozilla Firefox\\firefox.exe'], unix: ['/usr/bin/firefox'] },
  { name: 'LibreWolf', rel: ['LibreWolf\\librewolf.exe'], unix: ['/usr/bin/librewolf'] },
  { name: 'Waterfox', rel: ['Waterfox\\waterfox.exe'], unix: ['/usr/bin/waterfox'] },
  { name: 'Floorp', rel: ['Ablaze Floorp\\floorp.exe', 'Floorp\\floorp.exe'], unix: ['/usr/bin/floorp'] },
  { name: 'Zen', rel: ['Zen Browser\\zen.exe'], unix: ['/usr/bin/zen-browser'] },
  { name: 'Mullvad Browser', rel: ['Mullvad Browser\\Browser\\mullvadbrowser.exe'], unix: [] },
  { name: 'Brave', rel: ['BraveSoftware\\Brave-Browser\\Application\\brave.exe'], unix: ['/usr/bin/brave-browser', '/usr/bin/brave'] },
  { name: 'Chromium', rel: ['Chromium\\Application\\chrome.exe'], unix: ['/usr/bin/chromium', '/usr/bin/chromium-browser'] },
  { name: 'Chrome', rel: ['Google\\Chrome\\Application\\chrome.exe'], unix: ['/usr/bin/google-chrome'] },
  { name: 'Edge', rel: ['Microsoft\\Edge\\Application\\msedge.exe'], unix: ['/usr/bin/microsoft-edge'] },
  { name: 'Vivaldi', rel: ['Vivaldi\\Application\\vivaldi.exe'], unix: ['/usr/bin/vivaldi'] },
  { name: 'Yandex', rel: ['Yandex\\YandexBrowser\\Application\\browser.exe'], unix: ['/usr/bin/yandex-browser'] },
  { name: 'Thorium', rel: ['Thorium\\Application\\thorium.exe'], unix: ['/usr/bin/thorium-browser'] },
];
// no build for this OS she can drive (Safari: Apple only; IronFox, Fennec: Android only)
const UNDRIVABLE = /safari|ironfox|fennec/i;

const fsio = {
  exists: (p) => fs.existsSync(p),
  dirs: (d) => { try { return fs.readdirSync(d, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => path.join(d, e.name)); } catch { return []; } },
};

/** 'chrome' | 'firefox' | 'unknown' | null (can't be driven). By the files next to the exe, then by its name. */
function engineOf(exe, io = fsio) {
  const file = String(exe || '');
  if (!file || UNDRIVABLE.test(path.basename(file))) return null;
  const dir = path.dirname(file);
  if (['xul.dll', 'omni.ja', 'libxul.so'].some((f) => io.exists(path.join(dir, f)))) return 'firefox';
  const chromium = (d) => ['chrome_elf.dll', 'resources.pak', 'chrome_100_percent.pak'].some((f) => io.exists(path.join(d, f)));
  if (chromium(dir) || io.dirs(dir).some(chromium)) return 'chrome'; // Chromium keeps them in a version folder
  const b = path.basename(file).toLowerCase();
  if (/firefox|librewolf|waterfox|floorp|zen|mullvadbrowser/.test(b)) return 'firefox';
  if (/chrome|chromium|brave|msedge|vivaldi|thorium|opera|yandex/.test(b)) return 'chrome';
  return 'unknown';
}
const kindOf = (exe) => { const e = engineOf(exe, { exists: () => false, dirs: () => [] }); return e === 'unknown' ? null : e; };

const reg = (args) => execFileSync('reg', args, { encoding: 'utf8', windowsHide: true, timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] });
const exeIn = (text) => (String(text).match(/"([^"]+\.exe)"/i) || String(text).match(/REG_SZ\s+(\S+\.exe)/i) || [])[1] || null;

/** Browsers registered with Windows (Start menu "Internet" clients): [{ name, exe }]. */
function registered(run = reg) {
  if (process.platform !== 'win32') return [];
  const out = [];
  for (const root of ['HKLM\\SOFTWARE\\Clients\\StartMenuInternet', 'HKCU\\SOFTWARE\\Clients\\StartMenuInternet', 'HKLM\\SOFTWARE\\WOW6432Node\\Clients\\StartMenuInternet']) {
    let keys = [];
    // reg prints full hive names (HKEY_LOCAL_MACHINE\…): keep each subkey, query it by our short name
    const tail = root.slice(root.indexOf('\\')).toUpperCase() + '\\';
    try {
      keys = run(['query', root]).split(/\r?\n/).map((l) => l.trim())
        .filter((l) => l.toUpperCase().includes(tail))
        .map((l) => root + l.slice(l.toUpperCase().indexOf(tail) + tail.length - 1));
    } catch { continue; }
    for (const key of keys) {
      try { const exe = exeIn(run(['query', `${key}\\shell\\open\\command`, '/ve'])); if (exe) out.push({ name: key.split('\\').pop().replace(/\.exe$/i, ''), exe }); } catch { /* next */ }
    }
  }
  return out;
}

/** Browsers on this PC she can drive: [{ name, engine, exe }], one per exe. */
function installed({ io = fsio, extra = registered } = {}) {
  const out = [];
  const seen = new Set();
  const add = (name, exe) => {
    const key = exe.toLowerCase();
    if (seen.has(key) || !io.exists(exe)) return;
    const engine = engineOf(exe, io);
    if (!engine || engine === 'unknown') return; // only what is surely compatible goes in the list
    seen.add(key);
    out.push({ name, engine, exe });
  };
  for (const k of KNOWN) {
    const tries = process.platform === 'win32' ? PF.flatMap((root) => k.rel.map((r) => path.join(root, r))) : k.unix;
    const exe = tries.find((p) => io.exists(p));
    if (exe) add(k.name, exe);
  }
  for (const r of (typeof extra === 'function' ? extra() : extra) || []) add(r.name, r.exe);
  return out;
}

/** The exe of your Windows default browser, or null. */
function systemDefault(run = reg) {
  if (process.platform !== 'win32') return null;
  const base = 'HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\https';
  for (const key of [`${base}\\UserChoiceLatest`, `${base}\\UserChoice`]) {
    try {
      const prog = (run(['query', key, '/v', 'ProgId']).match(/ProgId\s+REG_SZ\s+(\S+)/) || [])[1];
      const exe = prog && exeIn(run(['query', `HKCR\\${prog}\\shell\\open\\command`, '/ve']));
      if (exe) return exe;
    } catch { /* next key */ }
  }
  return null;
}

/**
 * Browsers to try, first one first: your choice (a name or a path) or your default, then the rest found.
 * Each: { name, engine, exe, note? } — note says why it isn't the one asked for.
 */
function candidates(setting = 'auto', { io = fsio, defaultExe = systemDefault, extra = registered } = {}) {
  const found = installed({ io, extra });
  const s = String(setting || 'auto').trim();
  const fromExe = (exe) => {
    if (!exe) return null;
    const known = found.find((b) => b.exe.toLowerCase() === String(exe).toLowerCase());
    if (known) return known;
    const engine = io.exists(exe) ? engineOf(exe, io) : null;
    return engine ? { name: path.basename(exe, path.extname(exe)), engine, exe } : null;
  };
  let first = null;
  let want = '';
  if (s.toLowerCase() !== 'auto') {
    want = s;
    first = found.find((b) => b.name.toLowerCase() === s.toLowerCase()) || (/[\\/]/.test(s) ? fromExe(s) : null);
  } else {
    const def = typeof defaultExe === 'function' ? defaultExe() : defaultExe;
    want = def ? `${path.basename(def)} (по умолчанию)` : '';
    first = fromExe(def);
  }
  const list = first ? [first, ...found.filter((b) => b.exe.toLowerCase() !== first.exe.toLowerCase())] : found.slice();
  if (!first && want && list.length) list[0] = { ...list[0], note: `${want}: нет или им нельзя управлять — беру ${list[0].name}` };
  return list;
}

/** The browser she would use now (for the tray), or null. */
const resolve = (setting, opts) => candidates(setting, opts)[0] || null;

// her profile, one per browser (a Firefox profile can't be opened by Chromium and back)
const profileDir = (app, b) => path.join(app.getPath('userData'), 'capri-browser', b ? b.name.toLowerCase().replace(/\W+/g, '-') : '');

// ways to drive an engine, own protocol first, then BiDi
const MODES = {
  chrome: [{ browser: 'chrome', protocol: 'cdp' }, { browser: 'chrome', protocol: 'webDriverBiDi' }],
  firefox: [{ browser: 'firefox', protocol: 'webDriverBiDi' }],
  unknown: [{ browser: 'firefox', protocol: 'webDriverBiDi' }, { browser: 'chrome', protocol: 'webDriverBiDi' }, { browser: 'chrome', protocol: 'cdp' }],
};

// no proxy, no extra flags: the PC's own network and route
function defaultLaunch(dir, { headless, browser: b, mode }) {
  fs.mkdirSync(dir, { recursive: true });
  return require('puppeteer-core').launch({
    browser: mode.browser, protocol: mode.protocol, executablePath: b.exe, userDataDir: dir, headless,
    defaultViewport: headless ? { width: 1280, height: 900 } : null,
  });
}

const working = new Map(); // setting → { b, mode } that started last time: tried first

/** Starts the first compatible browser: { ctx, b, mode }. */
async function start(opts, headless) {
  const { app, launch = defaultLaunch } = opts;
  const list = opts.pick ? [].concat(opts.pick) : candidates(opts.browser);
  const key = String(opts.browser || 'auto');
  const tries = [];
  const last = !opts.pick && working.get(key);
  if (last) tries.push(last);
  for (const b of list) for (const mode of MODES[b.engine] || []) tries.push({ b, mode });
  const errors = [];
  for (const t of tries) {
    try {
      const ctx = await launch(profileDir(app, t.b), { headless, browser: t.b, mode: t.mode });
      if (!opts.pick) working.set(key, t);
      return { ctx, ...t };
    } catch (e) {
      errors.push(`${t.b.name}/${t.mode.protocol}: ${String(e && e.message || e).split('\n')[0]}`);
    }
  }
  throw new Error(errors.length ? `Ни один браузер не запустился — ${errors.join('; ')}` : 'Нет браузера, которым Капри может управлять (Firefox, LibreWolf, Brave, Chrome, Edge…)');
}

const pause = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- a profile of yours (e.g. Camoufox "MAIN", made for her, with your extensions) ----
// Never launched through puppeteer: that rewrites the profile's prefs (safe browsing, password saving and
// extension updates off) and only puts them back on a clean exit. Instead the browser runs as itself with
// a control port on 127.0.0.1, started by her or by you, and she attaches: her own window, closed after;
// the browser, its tabs and the profile stay as they were.
const DEFAULT_PORT = 19339;

/** The search page for a query. DuckDuckGo with its safe search off (kp=-2; Danyal 2026-11-27: the moderate
 *  default hid whole topics from the local model's research), its own onion too; another engine untouched. */
function searchAt(searchUrl, q) {
  const at = String(searchUrl || 'https://html.duckduckgo.com/html/?q={q}').replace('{q}', encodeURIComponent(q));
  try {
    const u = new URL(at);
    if (/duckduckgo\.com$|^duckduckgogg42\w*\.onion$/.test(u.hostname) && !u.searchParams.has('kp')) u.searchParams.set('kp', '-2');
    return u.toString();
  } catch {
    return at;
  }
}

/** The profile is open in a browser right now (Firefox holds parent.lock while running). */
function profileBusy(dir, io = fs) {
  const lock = path.join(dir, 'parent.lock');
  if (!io.existsSync(lock)) return false;
  try { io.closeSync(io.openSync(lock, 'r+')); return false; } catch (e) { return e.code === 'EBUSY' || e.code === 'EPERM'; }
}

const connectTo = (port) => require('puppeteer-core').connect({ browserWSEndpoint: `ws://127.0.0.1:${port}/session`, protocol: 'webDriverBiDi' });

function spawnBrowser(exe, dir, port, { headless = false } = {}) {
  const args = ['--profile', dir, '--remote-debugging-port', String(port)];
  if (headless) args.push('--headless');
  const child = require('child_process').spawn(exe, args, { detached: true, stdio: 'ignore', windowsHide: headless });
  child.unref(); // your browser: it stays when she's done or restarts
}

// A control session left behind (a client killed mid-job) locks everyone out until the browser restarts.
// Recovery, at most once per 10 minutes per profile: stop only the browser running THIS profile, start
// it again with the port; Firefox brings the tabs back through its crash recovery (saved every ~15 s).
const RESTART_GAP_MS = 10 * 60 * 1000;
const lastRestart = new Map();

/** The PIDs of the browser's main processes that run this profile (not its content processes). */
function profilePids(exe, dir, run = (args) => require('child_process').execFileSync('powershell.exe', args, { encoding: 'utf8', windowsHide: true, timeout: 15000 })) {
  const name = path.basename(String(exe || ''));
  if (!name || process.platform !== 'win32') return [];
  const want = path.resolve(dir).toLowerCase();
  const out = run(['-NoProfile', '-NonInteractive', '-Command',
    `Get-CimInstance Win32_Process -Filter "Name='${name.replace(/'/g, "''")}'" | ForEach-Object { "$($_.ProcessId)\`t$($_.CommandLine)" }`]);
  return String(out).split(/\r?\n/).map((l) => l.split('\t')).filter(([pid, cmd]) => pid && cmd
    && !/-contentproc/i.test(cmd) && cmd.toLowerCase().replace(/\//g, '\\').includes(want)).map(([pid]) => Number(pid)).filter(Boolean);
}

/** Main processes of the browser started with no profile at all (Windows brought it back after a reboot with
 *  a bare command line: no profile, no port) — the one holding the default profile. */
function barePids(exe, run = (args) => require('child_process').execFileSync('powershell.exe', args, { encoding: 'utf8', windowsHide: true, timeout: 15000 })) {
  const name = path.basename(String(exe || ''));
  if (!name || process.platform !== 'win32') return [];
  const out = run(['-NoProfile', '-NonInteractive', '-Command',
    `Get-CimInstance Win32_Process -Filter "Name='${name.replace(/'/g, "''")}'" | ForEach-Object { "$($_.ProcessId)\`t$($_.CommandLine)" }`]);
  return String(out).split(/\r?\n/).map((l) => l.split('\t')).filter(([pid, cmd]) => pid && cmd
    && !/-contentproc/i.test(cmd) && !/-?-profile\b|-P\s/i.test(cmd) && !/remote-debugging-port/i.test(cmd)).map(([pid]) => Number(pid)).filter(Boolean);
}

/** Windows restarts a browser that registered for it after a reboot — without the port (2026-11-27: her web
 *  was down after every reboot). user.js turns that off for this profile; the session restore keeps the tabs,
 *  and she opens the browser herself, with the port. */
function noWindowsRestart(dir, io = fs) {
  const file = path.join(dir, 'user.js');
  const line = 'user_pref("toolkit.winRegisterApplicationRestart", false);';
  try {
    const cur = io.existsSync(file) ? io.readFileSync(file, 'utf8') : '';
    if (!cur.includes('toolkit.winRegisterApplicationRestart')) io.writeFileSync(file, `${cur}${cur && !cur.endsWith('\n') ? '\n' : ''}${line}\n`);
  } catch { /* the profile is not ours to write: nothing */ }
}

async function restartProfileBrowser(b, dir, port, opts) {
  const key = path.resolve(dir).toLowerCase();
  if (Date.now() - (lastRestart.get(key) || 0) < RESTART_GAP_MS) return false;
  lastRestart.set(key, Date.now());
  const pids = (opts.findPids || profilePids)(b.exe, dir);
  if (!pids.length) return false;
  const kill = opts.killPid || ((pid) => { try { process.kill(pid); } catch { /* gone */ } });
  for (const pid of pids) kill(pid);
  const busy = opts.profileBusy || profileBusy;
  for (let i = 0; i < 40 && busy(dir); i++) await pause(opts.startPollMs ?? 500);
  console.warn(`[capri] ${b.name}: снята брошенная сессия управления — браузер с профилем перезапущен (${pids.join(',')})`);
  (opts.spawn || spawnBrowser)(b.exe, dir, port, { headless: false });
  return true;
}

/** Attaches to the browser on your profile, starting it (visible, as your browser) if it isn't running. */
async function attach(opts, { visible = false } = {}) {
  const dir = opts.profile;
  const port = Number(opts.port) || DEFAULT_PORT;
  const connect = opts.connect || connectTo;
  const busy = opts.profileBusy || profileBusy;
  const spawnIt = opts.spawn || spawnBrowser;
  const b = (opts.pick ? [].concat(opts.pick) : candidates(opts.browser))[0];
  const name = path.basename(dir);
  let refused = null;
  try { return { ctx: await connect(port), b, attached: true }; } catch (e) { refused = e; /* not running with the port */ }
  // the port answers but won't take her: Firefox allows one control session, and one is still held
  if (/Maximum number of active sessions/i.test(String(refused && refused.message))) {
    if (opts.autoRestart !== false && b && await restartProfileBrowser(b, dir, port, opts)) {
      for (let i = 0; i < (opts.startTries || 80); i++) {
        await pause(opts.startPollMs ?? 250);
        try { return { ctx: await connect(port), b, attached: true, restarted: true }; } catch { /* still starting */ }
      }
    }
    throw new Error(`К ${b ? b.name : 'браузеру'} уже подключена другая сессия управления (прошлая Капри не успела отключиться или другая программа). Перезапусти браузер с профилем «${opts.profileName || name}» — это её снимет.`);
  }
  if (opts.profileHygiene !== false) noWindowsRestart(dir);
  if (busy(dir)) {
    // open without the port (Windows brought it back after a reboot, or opened by hand): the same recovery as a
    // stale session — this profile's browser restarted with the port, its tabs back from the session restore
    const findPids = opts.findPids || ((exe, d) => { const p = profilePids(exe, d); return p.length ? p : barePids(exe); });
    if (opts.autoRestart !== false && b && await restartProfileBrowser(b, dir, port, { ...opts, findPids })) {
      for (let i = 0; i < (opts.startTries || 80); i++) {
        await pause(opts.startPollMs ?? 250);
        try { return { ctx: await connect(port), b, attached: true, restarted: true }; } catch { /* still starting */ }
      }
    }
    throw new Error(`Профиль «${opts.profileName || name}» открыт без порта управления. Закрой этот браузер — Капри откроет его сама (или запускай его из трея: «Браузер Капри → Открыть профиль»).`);
  }
  if (!b) throw new Error('Нет браузера для этого профиля');
  spawnIt(b.exe, dir, port, { headless: !visible && opts.headlessStart === true });
  for (let i = 0; i < (opts.startTries || 80); i++) {
    await pause(opts.startPollMs ?? 250);
    try { return { ctx: await connect(port), b, attached: true }; } catch { /* still starting */ }
  }
  throw new Error(`${b.name} с профилем «${opts.profileName || name}» не открыл порт управления ${port}`);
}

// Her one window in your browser, kept open between jobs: each job opens its tabs in it and closes only
// them, so neither the browser nor the window starts again; it's found again by its page each time, and
// opened again if you close it. The control connection lives only while a job runs (shared by jobs at
// the same time) and is ended right after: Firefox allows one such session, and one left behind by a
// killed or crashed Capri would lock her out until the browser restarts.
const WINDOW_MARK = 'capri-window';
const WINDOW_URL = `data:text/html;charset=utf-8,${encodeURIComponent(`<!--${WINDOW_MARK}--><title>Окно Капри</title><body style="background:#111;color:#bbb;font:15px sans-serif;padding:2em">Окно Капри: здесь она открывает свои вкладки и закрывает их, когда прочитала. Его можно свернуть.</body>`)}`;
const kept = new Map(); // port → { ctx, b, bc, anchor, users, ready }

/** Her window, connected for one job: { ctx, b, bc, anchor, release() }. */
async function herWindow(opts, { visible = false } = {}) {
  const wv = isWebview(opts) ? (opts.node || 'main') : null;
  const port = wv ? `webview:${wv}` : (Number(opts.port) || DEFAULT_PORT);
  let k = kept.get(port);
  if (!k || k.ctx?.connected === false) {
    k = { users: 0, webview: wv, serviceTabs: new Map() };
    kept.set(port, k);
    k.ready = (async () => {
      const { ctx, b, doneWebview } = wv ? await attachWebview(wv, opts) : await attach(opts, { visible });
      Object.assign(k, { ctx, b, doneWebview, bc: ctx.defaultBrowserContext() });
      if (ctx.once) ctx.once('disconnected', () => { if (kept.get(port) === k) kept.delete(port); }); // you closed the browser
    })().catch((e) => { if (kept.get(port) === k) kept.delete(port); throw e; });
  }
  k.users++;
  try {
    await k.ready;
    if (!k.anchor || (k.anchor.isClosed && k.anchor.isClosed())) {
      const pages = await k.bc.pages().catch(() => []);
      // her WebView: its own window's page is the anchor (what you see when it's shown)
      k.anchor = wv ? pages[0] : pages.find((p) => decodeURIComponent(p.url()).includes(WINDOW_MARK));
      if (!k.anchor) {
        if (wv) throw new Error('основная вкладка браузера Альтаир недоступна');
        k.anchor = await k.bc.newPage({ type: 'window', background: true });
        await k.anchor.goto(WINDOW_URL).catch(() => {});
      }
    }
  } catch (e) {
    k.users--;
    throw e;
  }
  let released = false;
  const release = async () => {
    if (released) return;
    released = true;
    if (--k.users > 0) return; // another job still on it
    // Keep the CDP connection and its service pages alive for the lifetime of the MAIN host.
    if (wv && opts.keepServiceTabs) return;
    if (kept.get(port) === k) kept.delete(port);
    await Promise.resolve().then(() => k.ctx.disconnect()).catch(() => {}); // ends the session; window and browser stay
    if (wv) { // her WebView after the job: memory pressure, and a fresh start if it stayed big
      k.doneWebview();
      await webviewNode.guard(wv, opts.webview).catch(() => {});
    }
  };
  return { ctx: k.ctx, b: k.b, bc: k.bc, anchor: k.anchor, serviceTabs: k.serviceTabs, release, alone: () => k.users <= 1, webview: wv };
}

const isWebview = (opts) => opts?.engine === 'webview';
const browserChecks = new Map(); // node -> background check, with an optional desktop page chosen by the user

async function showBrowser(opts = {}) {
  const node = opts.node || 'main';
  await webviewNode.ensure(node, opts.webview);
  if (!webviewNode.show(node)) throw new Error('Окно браузера Альтаир недоступно.');
  const check = browserChecks.get(node);
  if (check?.anchor && !check.desktop) {
    const desktop = { page: null };
    check.desktop = desktop;
    await check.anchor.goto(check.url, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
    if (check.desktop === desktop) desktop.page = check.anchor;
  }
  return true;
}

async function remoteBrowser(opts, what, body) {
  const node = opts.node || 'main';
  if (what === 'frame') await webviewNode.ensure(node, opts.webview).catch(() => {});
  return webviewNode.remote(node, what, body, { page: browserChecks.get(node)?.page });
}

/**
 * A check she can't pass: notify the user and leave the page in the background until they open it.
 */
async function humanPass(w, page, url, askHuman, waitMs = 5 * 60 * 1000, { pollMs = 2000 } = {}) {
  const node = w.webview;
  if (!page || browserChecks.has(node)) return false;
  const check = { page, anchor: w.anchor, url, desktop: null };
  browserChecks.set(node, check);
  let host = '';
  try { host = new URL(url).hostname; } catch {}
  try { await askHuman({ open: true, host, url, node }); } catch {}
  let passed = false;
  try {
    for (let t = 0; t < waitMs; t += pollMs) {
      await pause(pollMs);
      const pages = [check.desktop?.page, page].filter(Boolean);
      for (const candidate of pages) {
        const s = await candidate.evaluate(() => ({ title: document.title, text: (document.body?.innerText || '').slice(0, 3000) })).catch(() => null);
        if (s && !CHALLENGE.test(s.title) && !(s.text.length < 400 && CHALLENGE.test(s.text)) && s.text.length > 200) {
          passed = true;
          return true;
        }
      }
    }
  } finally {
    browserChecks.delete(node);
    try { await askHuman({ open: false, host, url, node, passed }); } catch {}
  }
  return false;
}

/** Her WebView helper, started if needed and connected over CDP: { ctx, b }. */
async function attachWebview(name, opts = {}) {
  const port = await webviewNode.ensure(name, opts.webview);
  webviewNode.use(name);
  let used = true;
  const doneWebview = () => {
    if (!used) return;
    used = false;
    webviewNode.done(name);
  };
  const connect = opts.connect || require('puppeteer-core').connect;
  let ctx;
  try {
    ctx = await connect({ browserURL: `http://127.0.0.1:${port}`, defaultViewport: null });
  } catch (error) {
    doneWebview();
    throw error;
  }
  // her own engine passes checks by being what it is: no webdriver flag (the helper's launch flag), your
  // language. No user-agent or navigator overrides: a UA that drops "Edg" while the client hints still say
  // Edge, and patched navigator getters, are exactly what Cloudflare/Turnstile look for (a check that you
  // click and it never passes, Danyal 2026-12-09).
  const prime = async (page) => {
    if (!page) return;
    await page.setExtraHTTPHeaders({ 'Accept-Language': 'ru-RU,ru;q=0.9,en-US;q=0.7,en;q=0.6' }).catch(() => {});
  };
  for (const p of await ctx.pages().catch(() => [])) await prime(p);
  ctx.on?.('targetcreated', async (t) => { try { if (t.type() === 'page') await prime(await t.page()); } catch {} });
  ctx.once?.('disconnected', doneWebview);
  return { ctx, doneWebview, b: { name: 'Браузер Альтаир (WebView)', engine: 'chrome', exe: 'altair-webview' } };
}

/** A page in her own window (the WebView has one window: every page in it is hers). */
function inHerWindow(w, p) {
  if (w.webview) return true;
  const hers = w.anchor?.mainFrame?.().browsingContext?.windowId;
  const winId = p.mainFrame?.().browsingContext?.windowId;
  return Boolean(hers && winId && winId === hers);
}

const withDeadline = (p, ms) => Promise.race([Promise.resolve().then(() => p), new Promise((r) => setTimeout(() => r('timeout'), ms).unref?.())]);

/**
 * Close one tab for real (2026-12-09): a YouTube page whose close failed in silence went on playing in a
 * background tab, and Camoufox grew 1.7 -> 15.9 GB during the bench. So: media stopped, page emptied
 * (about:blank), closed with a deadline; true only when the tab is gone.
 */
async function shutTab(page) {
  if (!page) return true;
  try { if (page.isClosed?.()) return true; } catch {}
  await withDeadline(page.evaluate?.(() => {
    for (const m of document.querySelectorAll('video, audio')) { try { m.pause(); m.removeAttribute('src'); m.load(); } catch {} }
  }), 1500).catch(() => {});
  await withDeadline(page.goto?.('about:blank', { waitUntil: 'commit', timeout: 2000 }), 2500).catch(() => {});
  if (webviewNode.closeTab(page)) {
    await withDeadline(new Promise((resolve) => page.once('close', resolve)), 3000).catch(() => {});
  } else {
    await withDeadline(page.close?.(), 3000).catch(() => {});
  }
  try { return page.isClosed ? page.isClosed() : true; } catch { return true; }
}

// Tabs a web action left open for a follow-up action: page -> time of the last action.
const actTabs = new Map();
const ACT_KEEP_MS = 10 * 60 * 1000;

/** The http(s) tabs left in her window (not her mark, not your kept Claude/Gemini tabs), closed.
 *  A tab of a recent web action (under ACT_KEEP_MS) stays for the next step, its media paused. */
async function sweepHerWindow(w, keepPatterns = [/claude\.ai/i, /gemini\.google\.com/i], now = Date.now()) {
  let closed = 0;
  const pages = await w.bc.pages().catch(() => []);
  const protectedTabs = new Set(Array.from(w.serviceTabs?.values() || [], (tab) => tab.page));
  for (const p of pages) {
    if (p === w.anchor || protectedTabs.has(p)) continue;
    try {
      if (!inHerWindow(w, p)) continue; // only her window: your own tabs stay yours
      const rawUrl = String(p.url?.() || '');
      if (!/^https?:\/\//i.test(rawUrl)) continue;
      if (decodeURIComponent(rawUrl).includes(WINDOW_MARK)) continue;
      if (keepPatterns.some((re) => re.test(rawUrl))) continue;
      const acted = actTabs.get(p);
      if (acted && now - acted < ACT_KEEP_MS) {
        await withDeadline(p.evaluate(() => { for (const m of document.querySelectorAll('video, audio')) { try { m.pause(); } catch {} } }), 1500).catch(() => {});
        continue;
      }
      if (await shutTab(p)) { closed += 1; actTabs.delete(p); }
    } catch {}
  }
  for (const p of [...actTabs.keys()]) { try { if (p.isClosed?.()) actTabs.delete(p); } catch { actTabs.delete(p); } }
  return closed;
}

function hasSession(port) {
  const k = kept.get(Number(port) || DEFAULT_PORT);
  return Boolean(k && k.ctx?.connected !== false);
}

/** Ends every control session she holds (on quit). */
async function releaseAll() {
  const all = [...kept.values()];
  kept.clear();
  await Promise.all(all.map((k) => Promise.resolve().then(() => k.ctx && k.ctx.disconnect()).catch(() => {})));
}

/** A new tab in her window (next to it, in the background), for one page. */
async function tabIn(w) {
  if (w.webview) return webviewNode.newTab(w.webview, w.ctx);
  const made = await w.bc.userContext.createBrowsingContext('tab', { referenceContext: w.anchor.mainFrame().browsingContext, background: true });
  const page = (await w.bc.pages()).find((p) => p.mainFrame().browsingContext === made);
  if (!page) throw new Error('вкладка в окне Капри не открылась');
  return page;
}

const DOWNLOAD_EXT_RE = /\.(?:exe|msi|msix|zip|rar|7z|tar|gz|bz2|xz|dmg|iso|apk|bin|dll|deb|rpm|mp4|webm|mov|mkv|avi|mp3|ogg|wav|flac|pdf)(?:$|\?)/i;
const DOWNLOAD_MIME_RE = /(?:^application\/(?:pdf|octet-stream|zip|x-7z-compressed|x-rar-compressed|x-msdownload|x-msi|vnd\.android\.package-archive)|^(?:video|audio)\/)/i;

async function probeDownloadUrl(url, fetchImpl = fetch) {
  if (!/^https?:\/\//i.test(String(url || ''))) return '';
  if (DOWNLOAD_EXT_RE.test(url)) return 'файл или медиа (для загрузки используй web_download)';
  try {
    const res = await fetchImpl(url, {
      method: 'HEAD',
      redirect: 'follow',
      signal: AbortSignal.timeout(2500),
    });
    const disp = String(res?.headers?.get?.('content-disposition') || '');
    const ctype = String(res?.headers?.get?.('content-type') || '').split(';')[0].trim().toLowerCase();
    if (/attachment/i.test(disp) || DOWNLOAD_MIME_RE.test(ctype)) {
      return `файл/вложение (${ctype || 'attachment'}) — автоскачивание при просмотре отключено`;
    }
  } catch { /* HEAD unsupported or network timeout: allow regular page load */ }
  return '';
}

function normalizeTabUrl(raw) {
  try {
    const u = new URL(String(raw || ''));
    u.hash = '';
    const p = u.pathname.length > 1 ? u.pathname.replace(/\/+$/, '') : u.pathname;
    return `${u.origin}${p}${u.search}`.toLowerCase();
  } catch {
    return String(raw || '').trim().toLowerCase();
  }
}

function appendUniqueLines(seenSet, accLines, chunkText) {
  for (const line of String(chunkText || '').split('\n')) {
    const t = line.trim();
    if (!t || seenSet.has(t)) continue;
    seenSet.add(t);
    accLines.push(t);
  }
}

/**
 * Her browser for one job: { browser, openTabs(), read(url, opts), readMany(urls), search(query), close() }.
 * Her own profile: headless, pages in parallel tabs, closed after. Your profile: her kept window in your
 * browser, a tab per page side by side; the tabs are closed after, the window and the browser stay.
 */
async function openSession(opts = {}) {
  const { chars = 10000, timeoutMs = 15000, settleMs = 2500, challengeWaitMs = 10000, pollMs = 1500 } = opts;
  const w = (opts.profile || isWebview(opts)) ? await herWindow(opts) : null;
  const { ctx, b } = w || await start(opts, true);
  const attached = Boolean(w);
  const tabs = new Set(); // this job's tabs in her window
  const allPages = async () => (await (w ? w.bc.pages() : ctx.pages()).catch(() => []))
    .filter((page) => !w?.webview || page !== w.anchor);
  const pageFor = async () => {
    if (!attached) return ctx.newPage();
    const tab = await tabIn(w);
    tabs.add(tab);
    return tab;
  };
  const stuck = new Set(); // tabs whose close failed: tried again when the job ends
  const done = async (page) => { tabs.delete(page); if (!(await shutTab(page))) stuck.add(page); else stuck.delete(page); };
  // a node that must be on Tor proves it first, from inside this very browser; else nothing is sent
  if (opts.verifyUrl) {
    const page = await pageFor();
    let ok = false;
    try {
      await page.goto(opts.verifyUrl, { waitUntil: 'domcontentloaded', timeout: Math.max(timeoutMs, 30000) }).catch(() => {});
      const said = await page.evaluate(() => document.body ? document.body.innerText : '').catch(() => '');
      ok = /"IsTor"\s*:\s*true/.test(said);
    } finally {
      await done(page);
    }
    if (!ok) {
      if (attached) await w.release();
      throw new Error('окно Tor не подтвердило, что идёт через Tor — запрос не отправлен');
    }
  }
  const SERVICE_FRAME_RE = /\/_\/bscframe|RotateCookiesPage|ogs\.google\.com\/u\/|js\.stripe\.com\/|m\.stripe\.network\/|\/rasterizer\.html|\.(?:svg|css|js)(?:\?|$)/i;
  const openTabs = async () => {
    const pages = await allPages();
    const out = [];
    const seen = new Set();
    for (const p of pages) {
      let rawUrl = '';
      try { rawUrl = String(p.url() || ''); } catch { continue; }
      if (!/^https?:\/\//i.test(rawUrl)) continue;
      if (decodeURIComponent(rawUrl).includes(WINDOW_MARK)) continue;
      if (SERVICE_FRAME_RE.test(rawUrl)) continue;
      if (seen.has(rawUrl)) continue;
      seen.add(rawUrl);
      const rawTitle = await p.title().catch(() => '');
      const title = String(rawTitle || '').replace(/\s+/g, ' ').trim().slice(0, 90);
      out.push({ url: rawUrl, title });
    }
    return out;
  };
  const empty = (blocked = false) => ({ text: '', title: '', blocked });
  const read = async (url, readOpts = {}) => {
    if (!/^https?:\/\//i.test(url)) return empty();
    if (DOWNLOAD_EXT_RE.test(url)) {
      return { text: '', title: '', blocked: 'файл или медиа (для загрузки используй web_download)', browser: b?.name, url };
    }
    if (!opts.verifyUrl && (opts.probeDownloads || typeof opts.headProbe === 'function')) {
      const hit = typeof opts.headProbe === 'function'
        ? await opts.headProbe(url).catch(() => '')
        : await probeDownloadUrl(url);
      if (hit) return { text: '', title: '', blocked: hit, browser: b?.name, url };
    }
    const wantReuse = readOpts.reuseOpenTab ?? attached;
    let page = null;
    let keepTab = false;
    if (wantReuse && !opts.verifyUrl) {
      const targetNorm = normalizeTabUrl(url);
      const pages = await allPages();
      page = pages.find((p) => {
        try {
          const u = String(p.url() || '');
          return /^https?:\/\//i.test(u) && normalizeTabUrl(u) === targetNorm;
        } catch { return false; }
      }) || null;
      if (page) keepTab = true;
    }
    if (!page) page = await pageFor();
    try {
      if (b?.engine === 'chrome' && typeof page.createCDPSession === 'function') {
        await page.createCDPSession().then((cdp) => cdp.send('Page.setDownloadBehavior', { behavior: 'deny' })).catch(() => {});
      }
      if (!keepTab) {
        // slow pages: whatever arrived by the deadline is read, the wait isn't a failure
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutMs }).catch(() => {});
        await pause(settleMs);
      } else {
        await pause(Math.min(settleMs, 350));
      }
      const look = async () => {
        const title = await page.title().catch(() => '');
        const snap = await page.evaluate(() => {
          const main = document.querySelector('article, main, [role=main]');
          const body = document.body ? document.body.innerText : '';
          const inMain = main ? main.innerText : '';
          const text = inMain && inMain.length > 300 ? inMain : body;
          return {
            text,
            scrollY: Math.round(window.scrollY || window.pageYOffset || 0),
            scrollHeight: Math.round(document.documentElement?.scrollHeight || document.body?.scrollHeight || 0),
            innerHeight: Math.round(window.innerHeight || 0),
          };
        }).catch(() => '');
        const rawText = typeof snap === 'string' ? snap : String(snap?.text || '');
        const clean = rawText
          .split('\n')
          .map((l) => l.trim())
          .filter((l) => l.length >= 12 && !/^(назад|вперёд|войти|регистрация|главная|меню|поиск|home|login|menu|search)$/i.test(l))
          .join('\n');
        return {
          title,
          clean,
          scrollY: typeof snap === 'object' ? (snap?.scrollY || 0) : 0,
          scrollHeight: typeof snap === 'object' ? (snap?.scrollHeight || 0) : 0,
          innerHeight: typeof snap === 'object' ? (snap?.innerHeight || 0) : 0,
          check: CHALLENGE.test(title) || (clean.length < 400 && CHALLENGE.test(clean)),
        };
      };
      let seen = await look();
      // many checks pass by themselves in a real browser: wait, don't solve, don't cut off
      for (let waited = 0; seen.check && waited < challengeWaitMs; waited += pollMs) {
        await pause(pollMs);
        seen = await look();
      }
      // still there, in her own WebView: she asks you to pass it in her window (Danyal 2026-12-09), then reads
      // again with the cookies the check left; she never clicks a check herself
      if (seen.check && w?.webview && typeof opts.askHuman === 'function') {
        if (await humanPass(w, page, url, opts.askHuman, opts.humanWaitMs)) {
          await page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutMs }).catch(() => {});
          await pause(settleMs);
          seen = await look();
        }
      }
      const scrollSteps = Math.max(0, Math.min(6, Math.trunc(Number(readOpts.scrollSteps) || 0)));
      const scrollDelayMs = Number(readOpts.scrollDelayMs ?? 900);
      let scrolledSteps = 0;
      const seenLines = new Set();
      const accLines = [];
      if (!seen.check) appendUniqueLines(seenLines, accLines, seen.clean);
      if (!seen.check && scrollSteps > 0) {
        let prevBottom = seen.scrollY + seen.innerHeight;
        let stagnant = 0;
        for (let step = 0; step < scrollSteps; step += 1) {
          const moved = await page.evaluate(() => {
            const dy = Math.max(320, Math.round((window.innerHeight || 800) * 0.85));
            const before = window.scrollY || window.pageYOffset || 0;
            window.scrollBy(0, dy);
            return (window.scrollY || window.pageYOffset || 0) !== before || (document.documentElement?.scrollHeight || 0) > before + (window.innerHeight || 0) + 10;
          }).catch(() => false);
          if (!moved) break;
          await pause(scrollDelayMs);
          scrolledSteps += 1;
          const next = await look();
          if (next.check) { seen = next; break; }
          appendUniqueLines(seenLines, accLines, next.clean);
          seen.title = next.title || seen.title;
          const nextBottom = next.scrollY + next.innerHeight;
          const atEnd = next.scrollHeight > 0 && nextBottom >= next.scrollHeight - 8 && nextBottom <= prevBottom + 8;
          prevBottom = nextBottom;
          stagnant = atEnd ? stagnant + 1 : 0;
          if (stagnant >= 2) break;
        }
      }
      const mergedText = accLines.length ? accLines.join('\n') : seen.clean;
      let finalUrl = url;
      if (typeof page.url === 'function') {
        try {
          const current = String(page.url() || '');
          if (current && current !== 'about:blank') {
            if (!/^https?:\/\//i.test(current)) return empty();
            finalUrl = current;
          }
        } catch {}
      }
      let media = [];
      let actions = [];
      if (!seen.check) {
        media = await page.evaluate(() => {
          const extRe = /\.(?:jpe?g|png|webp|gif|mp4|webm|mov|mkv|avi|mp3|ogg|wav|pdf|zip|7z)(?:$|\?)|[?&]format=(?:jpe?g|png|webp|gif|mp4)\b/i;
          const imgRe = /\.(?:jpe?g|png|webp|gif)(?:$|\?)|[?&]format=(?:jpe?g|png|webp|gif)\b/i;
          const vidRe = /\.(?:mp4|webm|mov|mkv|avi)(?:$|\?)|[?&]format=mp4\b/i;
          const junkRe = /(?:favicon|sprite|logo|emoji|smile|icon|avatar|badge|pixel|beacon|analytics|captcha)/i;
          const postSel = '[id^="post-"], [id^="post_"], .post, [data-testid="tweet"], article, .comment, .message';
          const msgSel = 'blockquote, .post__message, [id^="m"], [data-testid="tweetText"], .comment-body, .message-text, p';
          const cleanCtx = (raw) => String(raw || '')
            .replace(/\b\S+\.(?:jpe?g|png|webp|gif|mp4|webm)\b/gi, ' ')
            .replace(/\b\d+\s*[КKMGМГ]?[бbB]\s*,?\s*\d{2,4}\s*[xх×]\s*\d{2,4}(?:\s*,\s*\d{2}:\d{2}(?::\d{2})?)?/gi, ' ')
            .replace(/^(?:images?\s*\(?|\d{2,4}\s*[xх×]\s*\d{2,4})\b/gi, ' ')
            .replace(/\b(?:ответить|reply|цитировать|жалоба|скрыть|показать текст полностью)\b/gi, ' ')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 140);
          const extractContext = (el) => {
            try {
              const box = el.closest?.(postSel) || el.closest?.('li, section, figure');
              if (box) {
                const body = box.querySelector?.(msgSel);
                const txt = body ? cleanCtx(body.innerText || body.textContent || '') : '';
                if (txt.length >= 8 && !/^\d{2,4}\s*[xх×]\s*\d{2,4}$/i.test(txt)) return txt;
                const fallbackTxt = cleanCtx(box.innerText || box.textContent || '');
                if (fallbackTxt.length >= 8 && !/^\d{2,4}\s*[xх×]\s*\d{2,4}$/i.test(fallbackTxt)) return fallbackTxt;
              }
              const alt = cleanCtx(el.getAttribute?.('alt') || el.getAttribute?.('title') || '');
              return alt.length >= 6 && !/^\d{2,4}\s*[xх×]\s*\d{2,4}$/i.test(alt) ? alt : '';
            } catch { return ''; }
          };
          const list = [];
          let seq = 0;
          const push = (el, raw, prio) => {
            if (!raw || /^(?:data|blob|javascript):/i.test(raw)) return;
            try {
              const abs = new URL(raw, location.href).href;
              if (!/^https?:/i.test(abs) || junkRe.test(abs)) return;
              if (prio === 0 && !extRe.test(abs)) return;
              if (prio === 1 && !imgRe.test(abs) && /thumb/i.test(abs)) return;
              const kind = vidRe.test(abs) ? 'video' : (imgRe.test(abs) ? 'image' : 'file');
              const context = extractContext(el);
              list.push({ url: abs, kind, prio, context, order: seq++ });
            } catch {}
          };
          document.querySelectorAll('video, source, a[href], img').forEach((el) => {
            const tag = el.tagName.toLowerCase();
            if (tag === 'video' || tag === 'source') {
              push(el, el.getAttribute('src') || el.currentSrc, 0);
              push(el, el.getAttribute('poster'), 1);
            } else if (tag === 'a') {
              push(el, el.getAttribute('href'), 0);
            } else if (tag === 'img') {
              if ((el.naturalWidth > 0 && el.naturalWidth < 90) || (el.naturalHeight > 0 && el.naturalHeight < 90)) return;
              push(el, el.getAttribute('data-src') || el.getAttribute('src') || el.currentSrc, 1);
            }
          });
          // Deduplicate preserving best prio (full media over preview) and DOM post order
          const byUrl = new Map();
          for (const item of list) {
            const prev = byUrl.get(item.url);
            if (!prev || item.prio < prev.prio) {
              byUrl.set(item.url, {
                url: item.url,
                kind: item.kind,
                prio: item.prio,
                context: item.context || prev?.context || '',
                order: prev ? Math.min(prev.order, item.order) : item.order,
              });
            } else if (!prev.context && item.context) {
              prev.context = item.context;
            }
          }
          const sorted = [...byUrl.values()].sort((a, b) => (a.prio !== b.prio ? a.prio - b.prio : a.order - b.order));
          const videos = sorted.filter((x) => x.kind === 'video').slice(0, 10);
          const pickedUrls = new Set(videos.map((v) => v.url));
          const picked = [...videos];
          for (const item of sorted) {
            if (picked.length >= 32) break;
            if (!pickedUrls.has(item.url)) {
              pickedUrls.add(item.url);
              picked.push(item);
            }
          }
          picked.sort((a, b) => (a.prio !== b.prio ? a.prio - b.prio : a.order - b.order));
          return picked.map(({ url: u, kind, context }) => (context ? { url: u, kind, context } : { url: u, kind }));
        }).catch(() => []);
        if (readOpts.includeActions !== false && !opts.verifyUrl) {
          actions = await page.evaluate(() => {
            const challengeRe = /(?:captcha|turnstile|hcaptcha|recaptcha|altcha|verify you are human|are you a robot|не робот)/i;
            const noiseRe = /^(?:cookie|cookies|privacy|terms|политика конфиденциальности|пользовательское соглашение)$/i;
            const els = [...document.querySelectorAll('a[href], button, [role="button"], [role="tab"], summary, input[type="submit"], input:not([type="password"]):not([type="hidden"]):not([type="file"]):not([type="checkbox"]):not([type="radio"]), textarea')];
            const out = [];
            const seenKeys = new Set();
            let idx = 0;
            for (const el of els) {
              const rect = el.getBoundingClientRect?.();
              if (!rect || rect.width < 6 || rect.height < 6) continue;
              const style = window.getComputedStyle?.(el);
              if (style && (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0')) continue;
              const tag = el.tagName.toLowerCase();
              const isInput = tag === 'textarea' || (tag === 'input' && String(el.type || 'text').toLowerCase() !== 'submit');
              const kind = isInput ? 'input' : (tag === 'a' ? 'link' : 'button');
              const rawLabel = (isInput
                ? (el.getAttribute('placeholder') || el.getAttribute('aria-label') || el.getAttribute('name') || 'Поле ввода')
                : (el.innerText || el.getAttribute('aria-label') || el.getAttribute('title') || el.value || ''))
                .replace(/\s+/g, ' ').trim().slice(0, 80);
              const href = tag === 'a' ? (el.href || el.getAttribute('href') || '') : '';
              if (!rawLabel && !href) continue;
              if (rawLabel && noiseRe.test(rawLabel)) continue;
              if (challengeRe.test(`${rawLabel} ${href}`)) continue;
              if (tag === 'a' && /^(?:javascript:|mailto:|tel:)/i.test(href)) continue;
              const key = `${kind}:${rawLabel.toLowerCase()}:${href}`;
              if (seenKeys.has(key)) continue;
              seenKeys.add(key);
              idx += 1;
              try { el.setAttribute('data-capri-idx', String(idx)); } catch {}
              out.push({ idx, kind, text: rawLabel || href, ...(href ? { href } : {}) });
              if (out.length >= 24) break;
            }
            return out;
          }).catch(() => []);
        }
      }
      const offset = Math.max(0, Math.min(mergedText.length, Math.trunc(Number(readOpts.offset) || 0)));
      const sliceLimit = Math.max(200, Math.trunc(Number(readOpts.chars) || chars));
      const chunk = mergedText.slice(offset, offset + sliceLimit);
      return {
        text: chunk,
        title: seen.title,
        blocked: seen.check,
        browser: b.name,
        url: finalUrl,
        totalChars: mergedText.length,
        offset,
        hasMore: offset + chunk.length < mergedText.length,
        scrolledSteps,
        reusedOpenTab: keepTab,
        ...(Array.isArray(media) && media.length ? { media } : {}),
        ...(Array.isArray(actions) && actions.length ? { actions } : {}),
      };
    } catch {
      return empty();
    } finally {
      if (!keepTab) await done(page);
    }
  };
  const act = async (actOpts = {}) => {
    const url = String(actOpts.url || '').trim();
    if (!/^https?:\/\//i.test(url)) return { ok: false, error: 'Некорректный URL.' };
    if (opts.verifyUrl) return { ok: false, error: 'Интерактивные действия запрещены в этом режиме.' };
    const targetNorm = normalizeTabUrl(url);
    const pages = await allPages();
    let page = pages.find((p) => {
      try {
        const u = String(p.url() || '');
        return /^https?:\/\//i.test(u) && normalizeTabUrl(u) === targetNorm;
      } catch { return false; }
    }) || null;
    if (!page) {
      // the tab stays for the next action on the same page (one session per action), but only ACT_KEEP_MS
      // after the last one: then the sweep closes it (it used to stay open for good)
      page = await (attached ? tabIn(w) : ctx.newPage());
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutMs }).catch(() => {});
      await pause(settleMs);
    }
    if (attached) actTabs.set(page, Date.now());
    const res = await page.evaluate(({ idx, targetText, actKind, inputText, submit }) => {
      const challengeRe = /(?:captcha|turnstile|hcaptcha|recaptcha|altcha|verify you are human|are you a robot|не робот)/i;
      let el = null;
      if (Number.isInteger(idx) && idx > 0) {
        el = document.querySelector(`[data-capri-idx="${idx}"]`);
      }
      if (!el && targetText) {
        const needle = targetText.toLowerCase();
        const pool = [...document.querySelectorAll('a[href], button, [role="button"], [role="tab"], summary, input[type="submit"], input, textarea')];
        el = pool.find((cand) => {
          const rect = cand.getBoundingClientRect?.();
          if (!rect || rect.width < 6 || rect.height < 6) return false;
          const hay = [cand.innerText, cand.getAttribute('aria-label'), cand.getAttribute('title'), cand.getAttribute('placeholder'), cand.getAttribute('name'), cand.value, cand.href]
            .filter(Boolean).join(' ').toLowerCase();
          return hay.includes(needle);
        }) || null;
      }
      if (!el) return { ok: false, error: 'Подходящий элемент на странице не найден.' };
      const tag = el.tagName.toLowerCase();
      const inputType = String(el.type || '').toLowerCase();
      if (tag === 'input' && inputType === 'password') {
        return { ok: false, blocked: true, error: 'Пароли вводить нельзя — введи сам в браузере.' };
      }
      const label = [el.innerText, el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('placeholder'), el.value]
        .filter(Boolean).join(' ').replace(/\s+/g, ' ').trim().slice(0, 80);
      const href = tag === 'a' ? (el.href || el.getAttribute('href') || '') : '';
      if (challengeRe.test(`${label} ${href}`)) {
        return { ok: false, blocked: true, error: 'Проверки «не робот» и капчи не нажимаются автоматически.' };
      }
      try { el.scrollIntoView({ block: 'center', behavior: 'instant' }); } catch {}
      if (actKind === 'type') {
        el.focus?.();
        const proto = tag === 'textarea' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
        if (setter) setter.call(el, inputText);
        else el.value = inputText;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        if (submit) {
          el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }));
          el.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }));
          if (el.form && typeof el.form.requestSubmit === 'function') {
            try { el.form.requestSubmit(); } catch {}
          }
        }
        return { ok: true, kind: 'type', label: label || 'Поле ввода' };
      }
      if (tag === 'a' && el.getAttribute('target') === '_blank') {
        el.setAttribute('target', '_self');
      }
      el.click();
      return { ok: true, kind: tag === 'a' ? 'link' : 'button', label: label || href || tag, href };
    }, {
      idx: Number.isInteger(Number(actOpts.index)) ? Number(actOpts.index) : 0,
      targetText: String(actOpts.target || '').trim(),
      actKind: actOpts.action === 'type' ? 'type' : 'click',
      inputText: String(actOpts.text || ''),
      submit: Boolean(actOpts.submit),
    }).catch((e) => ({ ok: false, error: e?.message || 'Ошибка действия на странице' }));
    if (!res?.ok) return res;
    await pause(Number(actOpts.waitMs ?? 1500));
    const afterUrl = (() => {
      try {
        const cur = String(page.url?.() || '');
        return /^https?:\/\//i.test(cur) ? cur : url;
      } catch { return url; }
    })();
    const updated = await read(afterUrl, { reuseOpenTab: true, includeActions: true });
    return {
      ok: true,
      actionDone: res,
      ...updated,
    };
  };
  /** Click Play inside an open video player, sniff m3u8/mp4 stream URLs, or capture a frame burst from the player. */
  const capturePlayer = async (url, capOpts = {}) => {
    const link = String(url || '').trim();
    if (!/^https?:\/\//i.test(link) || opts.verifyUrl) return null;
    const targetNorm = normalizeTabUrl(link);
    const pages = await allPages();
    let page = pages.find((p) => {
      try { const u = String(p.url() || ''); return /^https?:\/\//i.test(u) && normalizeTabUrl(u) === targetNorm; } catch { return false; }
    }) || null;
    const openedHere = !page;
    if (!page) {
      page = await pageFor();
      await page.goto(link, { waitUntil: 'domcontentloaded', timeout: timeoutMs }).catch(() => {});
      await pause(settleMs);
    }
    const foundStreams = [];
    const onResp = (resp) => {
      try {
        const u = String(resp.url?.() || '');
        const ct = String(resp.headers?.()?.['content-type'] || '');
        if (/\.m3u8(?:$|\?)|\.mpd(?:$|\?)|\.(?:mp4|webm|mov)(?:$|\?)/i.test(u) || /(?:mpegurl|dash\+xml|^video\/)/i.test(ct)) {
          if (/^https?:\/\//i.test(u)) foundStreams.push(u);
        }
      } catch {}
    };
    try {
      if (typeof page.on === 'function') page.on('response', onResp);
      const pre = await page.evaluate(() => {
        const title = document.title || '';
        const text = document.body?.innerText || '';
        const srcs = [...document.querySelectorAll('video, video source')].map((v) => v.currentSrc || v.src || '').filter((s) => /^https?:\/\//i.test(s));
        return { title, text, srcs };
      }).catch(() => ({ title: '', text: '', srcs: [] }));
      if (CHALLENGE.test(pre.title) || (pre.text.length < 400 && CHALLENGE.test(pre.text))) {
        return { blocked: true, title: pre.title, url: link };
      }
      if (pre.srcs.length) foundStreams.push(...pre.srcs);
      await page.evaluate(() => {
        const sel = 'button[aria-label*="play" i], button[title*="play" i], .ytp-play-button, .vjs-play-control, [data-testid="playButton"], video';
        const el = document.querySelector(sel);
        if (el && typeof el.click === 'function') el.click();
        const vid = document.querySelector('video');
        if (vid && typeof vid.play === 'function') vid.play().catch(() => {});
      }).catch(() => {});
      await pause(Number(capOpts.sniffMs ?? 3000));
      const streamUrl = foundStreams.find((u) => /\.m3u8/i.test(u)) || foundStreams[0] || '';
      const title = await page.title().catch(() => pre.title || '');
      const curUrl = typeof page.url === 'function' ? String(page.url() || link) : link;
      if (streamUrl) {
        return { streamUrl, title, url: curUrl };
      }
      // Fallback for MSE/blob players without direct URL: burst-capture frames from the video element / viewport
      const frameCount = Math.max(3, Math.min(9, Number(capOpts.frames || 6)));
      const frameDir = require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'capri-bcap-'));
      const framePaths = [];
      if (typeof page.screenshot === 'function') {
        const box = await page.evaluate(() => {
          const v = document.querySelector('video');
          const r = v?.getBoundingClientRect?.();
          return r && r.width >= 120 && r.height >= 80
            ? { x: Math.max(0, Math.round(r.x)), y: Math.max(0, Math.round(r.y)), width: Math.round(r.width), height: Math.round(r.height) }
            : null;
        }).catch(() => null);
        for (let i = 0; i < frameCount; i += 1) {
          const out = require('node:path').join(frameDir, `cap-${i}.png`);
          try {
            await page.screenshot({ path: out, ...(box ? { clip: box } : {}) });
            framePaths.push(out);
          } catch {}
          if (i < frameCount - 1) await pause(Number(capOpts.intervalMs ?? 1100));
        }
      }
      return { framePaths, frameDir, title, url: curUrl };
    } finally {
      if (typeof page.off === 'function') page.off('response', onResp);
      if (openedHere) await done(page);
      else { // a tab that was already open stays, but not playing in the background
        await withDeadline(page.evaluate(() => { for (const m of document.querySelectorAll('video, audio')) { try { m.pause(); } catch {} } }), 1500).catch(() => {});
      }
    }
  };
  /** Fetch binary file bytes via an existing/open Camoufox context so session cookies & Referer apply cleanly. */
  const downloadMedia = async (mediaUrl, pageUrl = '') => {
    const target = String(mediaUrl || '').trim();
    if (!/^https?:\/\//i.test(target) || opts.verifyUrl) return null;
    const pages = await allPages();
    let page = null;
    let openedHere = false;
    try {
      const host = new URL(pageUrl || target).hostname.replace(/^www\./, '').toLowerCase();
      page = pages.find((p) => {
        try {
          const u = String(p.url() || '');
          return /^https?:\/\//i.test(u) && (pageUrl ? normalizeTabUrl(u) === normalizeTabUrl(pageUrl) : new URL(u).hostname.replace(/^www\./, '').toLowerCase() === host);
        } catch { return false; }
      }) || null;
      if (!page) {
        page = await pageFor();
        openedHere = true;
        if (pageUrl && /^https?:\/\//i.test(pageUrl)) {
          await page.goto(pageUrl, { waitUntil: 'domcontentloaded', timeout: timeoutMs }).catch(() => {});
          await pause(800);
        }
      }
      const res = await page.evaluate(async (u) => {
        const r = await fetch(u, { credentials: 'include' });
        if (!r.ok) return { ok: false, status: r.status };
        const ct = String(r.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
        if (ct === 'text/html' || ct === 'application/xhtml+xml') return { ok: false, html: true };
        const ab = await r.arrayBuffer();
        if (ab.byteLength > 45 * 1024 * 1024) return { ok: false, tooBig: true };
        const bytes = new Uint8Array(ab);
        let bin = '';
        for (let i = 0; i < bytes.length; i += 8192) {
          bin += String.fromCharCode(...bytes.subarray(i, i + 8192));
        }
        return { ok: true, base64: btoa(bin), mime: ct, finalUrl: r.url || u };
      }, target).catch(() => null);
      return res;
    } finally {
      if (openedHere && page) await done(page);
    }
  };
  const readMany = async (urls, onRead) => {
    const links = [].concat(urls || []).map(String);
    let count = 0;
    const readOne = async (url) => {
      onRead?.(url, count, links.length);
      const page = await read(url);
      if (page?.text && !page.blocked) count += 1;
      onRead?.(url, count, links.length);
      return page;
    };
    if (!attached) return Promise.all(links.map(readOne));
    const out = [];
    for (const url of links) out.push(await readOne(url));
    return out;
  };
  /** Results from a search page opened in this browser: [{ title, url, snippet, engine }]. engine 'ahmia': onion sites. */
  const search = async (query, { limit = 8, engine } = {}) => {
    const q = String(query || '').trim().slice(0, 300);
    if (!q) return [];
    const page = await pageFor();
    if (engine === 'ahmia') {
      try {
        // its form carries a one-time hidden field against bots: read it from the home page, as a browser does
        const base = String(opts.ahmiaUrl || '').replace(/\/$/, '');
        const wait = { waitUntil: 'domcontentloaded', timeout: Math.max(timeoutMs, 45000) };
        await page.goto(`${base}/`, wait).catch(() => {});
        const hidden = await page.evaluate(() => [...document.querySelectorAll('#searchForm input[type=hidden]')].map((i) => [i.name, i.value])).catch(() => []);
        const extra = (hidden || []).map(([k, v]) => `&${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('');
        await page.goto(`${base}/search/?q=${encodeURIComponent(q)}${extra}`, wait).catch(() => {});
        const raw = await page.evaluate(() => [...document.querySelectorAll('li.result')].map((li) => {
          const a = li.querySelector('h4 a');
          return a ? { title: a.innerText, href: a.getAttribute('href'), snippet: (li.querySelector('p') || {}).innerText || '', cite: (li.querySelector('cite') || {}).innerText || '' } : null;
        }).filter(Boolean)).catch(() => []);
        return ahmiaResults(raw).slice(0, limit);
      } finally {
        await done(page);
      }
    }
    try {
      const at = searchAt(opts.searchUrl, q);
      await page.goto(at, { waitUntil: 'domcontentloaded', timeout: Math.max(timeoutMs, opts.verifyUrl ? 30000 : 0) }).catch(() => {});
      // DuckDuckGo's HTML page (Tor) or our SearXNG's (the open web, 2026-11-27): each has its own markup
      const raw = await page.evaluate(() => {
        const searx = [...document.querySelectorAll('article.result')];
        if (searx.length) {
          return { kind: 'searx', rows: searx.map((r) => {
            const a = r.querySelector('h3 a');
            const s = r.querySelector('p.content');
            const engines = [...r.querySelectorAll('.engines span')].map((e) => e.innerText.trim()).filter(Boolean);
            return a ? { title: a.innerText, href: a.href, snippet: s ? s.innerText : '', engines } : null;
          }).filter(Boolean) };
        }
        return { kind: 'ddg', rows: [...document.querySelectorAll('.result')].map((r) => {
          const a = r.querySelector('a.result__a');
          const s = r.querySelector('.result__snippet');
          return a ? { title: a.innerText, href: a.href, snippet: s ? s.innerText : '' } : null;
        }).filter(Boolean) };
      }).catch(() => ({ kind: 'ddg', rows: [] }));
      return (raw.kind === 'searx' ? searxResults(raw.rows) : duckResults(raw.rows)).slice(0, limit);
    } finally {
      await done(page);
    }
  };
  const close = async ({ sweep = true } = {}) => {
    for (const t of [...tabs]) await done(t); // left over by a job that broke off
    for (const t of [...stuck]) if (await shutTab(t)) stuck.delete(t);
    // the last job on her window: nothing of hers may stay open in it (a tab that refused to close, a page
    // an action opened); Claude/Gemini tabs you keep there and your own windows are not touched
    if (sweep && attached && w.alone()) await sweepHerWindow(w).catch(() => 0);
    // your profile: her window stays for the next job, the session ends; her own: the browser goes
    if (attached) await w.release();
    else await Promise.resolve().then(() => ctx.close()).catch(() => {});
  };
  /** A tab of this session for your own steps (e.g. a dialogue with Gemini); closed after. */
  const withTab = async (fn) => {
    const page = await pageFor();
    try { return await fn(page); } finally { await done(page); }
  };
  /**
   * A tab that stays (your profile): the first open one whose address matches `match` (pin it, and it
   * survives restarts), else a new one in her window opened at `url`. Not closed after. Her own
   * profile has no lasting window: a passing tab instead.
   */
  const findKept = async (match, url) => {
    // only in HER window: a tab of the same site in your own windows stays yours
    const pages = await w.bc.pages().catch(() => []);
    let page = pages.find((p) => {
      try { return match.test(p.url()) && inHerWindow(w, p); } catch { return false; }
    });
    if (!page) {
      page = await tabIn(w);
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: Math.max(timeoutMs, 60000) }).catch(() => {});
    }
    return page;
  };
  const withKept = async (match, url, fn) => {
    if (!attached) return withTab(fn);
    if (!w.webview || !opts.keepServiceTabs) return fn(await findKept(match, url));
    let tab = w.serviceTabs.get(url);
    if (!tab || tab.page?.isClosed?.()) {
      tab = {};
      tab.ready = findKept(match, url).then((page) => (tab.page = page));
      w.serviceTabs.set(url, tab);
    }
    let page;
    try { page = await tab.ready; } catch (error) {
      if (w.serviceTabs.get(url) === tab) w.serviceTabs.delete(url);
      throw error;
    }
    return fn(page);
  };
  return { browser: b && b.name, attached: Boolean(attached), openTabs, read, readMany, act, capturePlayer, downloadMedia, search, withTab, withKept, close };
}

/** DuckDuckGo's HTML results: its /l/?uddg= redirect unwrapped, ads (y.js) out, one per site. */
function duckResults(raw) {
  const seen = new Set();
  const out = [];
  for (const r of raw || []) {
    let url = String(r.href || '');
    try {
      const u = new URL(url, 'https://duckduckgo.com');
      const ddg = /duckduckgo\.com$|^duckduckgogg42\w*\.onion$/.test(u.hostname); // its site or its onion
      if (ddg && u.pathname === '/l/') url = u.searchParams.get('uddg') || '';
      else if (ddg) continue; // y.js ads and its own links
      const host = new URL(url).hostname.replace(/^www\./, '');
      if (!/^https?:/.test(url) || seen.has(host)) continue;
      seen.add(host);
    } catch { continue; }
    out.push({ title: String(r.title || '').trim().slice(0, 160), url, snippet: String(r.snippet || '').replace(/\s+/g, ' ').trim().slice(0, 300), engine: 'duckduckgo (браузер)' });
  }
  return out;
}

/** Our SearXNG's HTML results (opened in her browser): direct links, one per site, its engines named. */
function searxResults(raw) {
  const seen = new Set();
  const out = [];
  for (const r of raw || []) {
    const url = String(r.href || '');
    try {
      const host = new URL(url).hostname.replace(/^www\./, '');
      if (!/^https?:/.test(url) || seen.has(host)) continue;
      seen.add(host);
    } catch { continue; }
    const engines = Array.isArray(r.engines) && r.engines.length ? r.engines.join(', ') : 'searxng';
    out.push({ title: String(r.title || '').trim().slice(0, 160), url, snippet: String(r.snippet || '').replace(/\s+/g, ' ').trim().slice(0, 300), engine: `${engines} (SearXNG, браузер)` });
  }
  return out;
}

/** Ahmia's results: the onion address out of its /search/redirect link (or its <cite>), one per site. */
function ahmiaResults(raw) {
  const seen = new Set();
  const out = [];
  for (const r of raw || []) {
    let url = '';
    try { url = new URL(String(r.href || ''), 'http://ahmia.local').searchParams.get('redirect_url') || ''; } catch { /* below */ }
    if (!url && r.cite) url = `http://${String(r.cite).trim()}`;
    let host;
    try { host = new URL(url).hostname; } catch { continue; }
    if (!/\.onion$/i.test(host) || seen.has(host)) continue;
    seen.add(host);
    out.push({ title: String(r.title || '').replace(/\s+/g, ' ').trim().slice(0, 160), url, snippet: String(r.snippet || '').replace(/\s+/g, ' ').trim().slice(0, 300), engine: 'ahmia (onion)' });
  }
  return out;
}

/**
 * Text of a page after its scripts ran: { text, title, blocked, browser, url }. Read-only.
 * blocked: a human check is still on the page after waiting; the text she got is kept anyway.
 */
async function readRendered(url, opts = {}) {
  return (await readRenderedMany([url], opts))[0];
}

/** Several pages in one browser: [{ text, title, blocked, browser, url }]; a page that fails reads empty. */
async function readRenderedMany(urls, opts = {}) {
  const list = [].concat(urls || []).map(String);
  if (!list.some((u) => /^https?:\/\//i.test(u))) return list.map(() => ({ text: '', title: '', blocked: false }));
  const s = await openSession(opts);
  try {
    return await s.readMany(list);
  } finally {
    await s.close();
  }
}

/** Opens her browser in a visible window: to sign in, or (your profile) to start it with her control port. */
async function openForSignIn(url, opts = {}) {
  const target = /^https?:\/\//i.test(String(url)) ? url : 'about:blank';
  if (isWebview(opts)) {
    const w = await herWindow(opts);
    try {
      const check = browserChecks.get(w.webview);
      if (check) check.desktop = null;
      if (target !== 'about:blank') await w.anchor.goto(target, { waitUntil: 'domcontentloaded', timeout: 30000 });
    } finally {
      await w.release();
    }
    return true;
  }
  if (opts.profile) {
    const w = await herWindow(opts, { visible: true }); // started with her port if it wasn't; her window kept
    try {
      if (target !== 'about:blank') await (await w.bc.newPage()).goto(target).catch(() => {}); // a tab of yours
    } finally {
      await w.release();
    }
    return true;
  }
  const { ctx } = await start(opts, false);
  const page = (await ctx.pages())[0] || (await ctx.newPage());
  await page.goto(target).catch(() => {});
  return ctx; // closed by you, with the window
}

/** Close temporary http(s) tabs inside Capri's own window, preserving WINDOW_MARK and kept Claude/Gemini tabs. */
async function closeExtraHerTabs(opts = {}, keepPatterns = [/claude\.ai/i, /gemini\.google\.com/i]) {
  const port = Number(opts.port) || DEFAULT_PORT;
  if (!isWebview(opts) && !kept.get(port) && opts.profile && !profileBusy(opts.profile)) return { closed: 0 };
  let w = null;
  let closed = 0;
  try {
    w = await herWindow(opts);
    const pages = await w.bc.pages().catch(() => []);
    for (const p of pages) {
      if (p === w.anchor) continue;
      try {
        if (!inHerWindow(w, p)) continue;
        const rawUrl = String(p.url?.() || '');
        if (!/^https?:\/\//i.test(rawUrl)) continue;
        if (decodeURIComponent(rawUrl).includes(WINDOW_MARK)) continue;
        if (keepPatterns.some((re) => re.test(rawUrl))) continue;
        if (await shutTab(p)) closed += 1;
      } catch {}
    }
  } catch {} finally {
    if (w) await w.release().catch(() => {});
  }
  return { closed };
}

module.exports = {
  readRendered, readRenderedMany, openSession, attach, herWindow, hasSession, releaseAll, closeExtraHerTabs, shutTab, sweepHerWindow, actTabs, ACT_KEEP_MS, humanPass, showBrowser, remoteBrowser, ahmiaResults, profilePids, barePids, noWindowsRestart, searchAt, forgetWindows: () => kept.clear(), WINDOW_MARK, profileBusy, duckResults, searxResults, DEFAULT_PORT, openForSignIn, profileDir, candidates, resolve, installed, registered, systemDefault,
  engineOf, kindOf, classifyWebActionRisk, CHALLENGE, KNOWN, MODES,
};
