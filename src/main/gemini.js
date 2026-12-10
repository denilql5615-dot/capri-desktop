'use strict';

// Gemini as an adviser: a second opinion and a researcher for her and your agents, through the Gemini
// site (gemini.google.com) in ONE lasting tab of her window in your browser (Camoufox MAIN), on your own
// Google account and its subscription limits — a dialogue, never access to code or files beyond what is
// attached on purpose.
//   - its tab stays open between questions (pin it once: it is found again after restarts);
//   - one question at a time, a pause between them (a person's pace, not a flood);
//   - a new chat per task, or the same chat continued by its id (the /app/<id> part of its address);
//   - a model by role (Flash-Lite, Hydrogen, Neon), picked in its own model menu; always in "Задача" mode;
//   - files attached through its upload field — only from your work folders, never keys or secrets;
//   - no Tor filter: Tor material is sent here like anything else (Danyal 2026-12-08).

const fs = require('fs');
const os = require('os');
const path = require('path');
const { readUsageIn } = require('./gemini-usage');
const { activityPhase } = require('./activity-phase');

// Which signed-in Google account Gemini runs in: CAPRI_GEMINI_AUTHUSER=1 opens /u/1/ (the second account in her
// browser), so the notebook account can differ from the first one (the claude.ai sign-in lives there).
const AUTHUSER = String(process.env.CAPRI_GEMINI_AUTHUSER || '').trim();
const GEMINI_BASE = /^[1-9]\d*$/.test(AUTHUSER) ? `https://gemini.google.com/u/${AUTHUSER}` : 'https://gemini.google.com';
const GEMINI_URL = `${GEMINI_BASE}/app`;
const GEMINI_TAB = /^https:\/\/gemini\.google\.com\/(?:u\/\d+\/)?(?:app|notebook)(?:[/?#]|$)/i; // its chat or notebook, not hidden helper frames
const DEFAULT_NOTEBOOK = 'genesis hub';
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const notebookCache = new Map();

// what each model is for (public benchmarks and reviews, Nov–Dec 2026 — vault note GENESIS/Модели — роли
// агентов): Hydrogen is the default in notebook mode; Neon consumes ~10x more quota and is opt-in only.
const MODELS = {
  fast: 'Hydrogen', // Flash-Lite isn't in the notebook switcher; fast default is Hydrogen
  everyday: 'Hydrogen', // everyday tasks, code, reviews and quick analysis (default)
  hydrogen: 'Hydrogen',
  code: 'Hydrogen',
  research: 'Neon', // deep analysis only (explicit opt-in)
  hardest: 'Neon', // hardest reasoning and final checks (explicit opt-in)
  neon: 'Neon',
  carbon: 'Carbon',
};

let queue = Promise.resolve();
let pending = 0;
let lastAt = 0;

function enqueue(run) {
  pending += 1;
  const p = queue.then(run).finally(() => { pending -= 1; });
  queue = p.catch(() => {});
  return p;
}

function readUsage(open) {
  if (pending) return Promise.resolve(null);
  return enqueue(async () => {
    const session = await open();
    try {
      if (!session.attached) return null;
      const windows = await session.withKept(GEMINI_TAB, GEMINI_URL, readUsageIn);
      return windows.length ? { windows, checkedAt: Date.now() } : null;
    } finally {
      await session.close();
    }
  });
}

/** A chat id from an address or an id: "ccfa5ca0a07a98a5", or null (never from /notebook/<uuid>). */
function chatId(value) {
  const raw = String(value || '').trim();
  if (!raw || /(?:^|\/)notebook\//i.test(raw)) return null;
  const m = raw.match(/(?:^|\/app\/)([0-9a-f]{8,})\b/i) || (/^[0-9a-f]{8,}$/i.test(raw) ? [raw, raw] : null);
  return m ? m[1] : null;
}

// files that may go to Google: from your work folders only; never keys, tokens, configs with secrets
const home = os.homedir();
const ALLOWED_ROOTS = [
  path.join(home, 'Documents'), path.join(home, 'Downloads'), path.join(home, 'Desktop'), path.join(home, 'Pictures'),
  'D:\\Capri\\capri-desktop', 'D:\\Capri\\genesis-src', 'D:\\Capri\\capri-android-ref', 'D:\\Capri\\reports', 'D:\\Obsidian\\C.A.P.R.I',
  'D:\\Capri\\styles', // 2.7a: only cloud-allowed styles are sent (styles-engine geminiImageRequest checks it)
].map((p) => path.resolve(p).toLowerCase());
const SECRET = /(^|[\\/])(\.ssh|\.gnupg|\.capri|\.aws|\.azure|\.kube|node_modules|\.git)([\\/]|$)|\.(pem|key|p12|pfx|kdbx|dpapi|ovpn|conf|env|cookies?|sqlite)$|(^|[\\/])(id_[a-z0-9]+|\.env[^\\/]*|credentials[^\\/]*|secrets?[^\\/]*|token[^\\/]*|config\.json|pim-mcp[^\\/]*)$|протон/i;
const MAX_FILES = 10;
const MAX_BYTES = 50 * 1024 * 1024;

/** The files to attach, checked: absolute, existing, in a work folder, not a secret, not too big. */
function checkFiles(list, { exists = fs.existsSync, size = (f) => fs.statSync(f).size } = {}) {
  const files = [].concat(list || []).map((f) => String(f || '').trim()).filter(Boolean);
  if (files.length > MAX_FILES) throw new Error(`не больше ${MAX_FILES} файлов за раз`);
  return files.map((f) => {
    const abs = path.resolve(f);
    const low = abs.toLowerCase();
    if (!ALLOWED_ROOTS.some((r) => low === r || low.startsWith(r + path.sep))) throw new Error(`файл вне рабочих папок, в Gemini не отправляю: ${abs}`);
    if (SECRET.test(abs)) throw new Error(`похоже на ключ или секрет, в Gemini не отправляю: ${path.basename(abs)}`);
    if (!exists(abs)) throw new Error(`нет файла: ${abs}`);
    if (size(abs) > MAX_BYTES) throw new Error(`файл больше 50 МБ: ${path.basename(abs)}`);
    return abs;
  });
}

/**
 * Asks Gemini in its tab: { answer, chat, model, signedIn }. page: a puppeteer page.
 * opts: { chat, model, files, timeoutMs, pollMs, requireSignIn }.
 */
const IMAGE = /\.(png|jpe?g|gif|webp|bmp)$/i;
const DOC = /\.(pdf|docx|xlsx|pptx)$/i;
const TEXT = /\.(txt|md|markdown|json|json5|ya?ml|toml|ini|csv|tsv|xml|html?|css|scss|js|mjs|cjs|jsx|ts|tsx|py|ps1|sh|bat|cmd|kt|kts|java|c|h|cpp|hpp|cs|go|rs|rb|php|lua|sql|gradle|properties|log|diff|patch|srt|vue|svelte)$/i;
const INLINE_CHARS = 120000;

/** Images (pasted) and the rest (put into the question as text); an unknown type is refused. */
function splitFiles(files) {
  const images = [];
  const inline = [];
  for (const f of files) {
    if (IMAGE.test(f)) images.push(f);
    else if (TEXT.test(f) || DOC.test(f)) inline.push(f);
    else throw new Error(`такой файл в Gemini не передаю (нужна картинка, текст, код или PDF/DOCX/XLSX/PPTX): ${path.basename(f)}`);
  }
  return { images, inline };
}

/** Files as fenced blocks under the question: text as it is, documents through MarkItDown. */
async function inlineFiles(files, { extract, read = (f) => fs.readFileSync(f, 'utf8') } = {}) {
  const parts = [];
  let left = INLINE_CHARS;
  for (const f of files) {
    let body;
    if (DOC.test(f)) {
      const run = extract || require('./hub-artifacts').extractDocumentText;
      body = (await run(f, { maxChars: left })).text || '';
      if (!body.trim()) throw new Error(`не удалось достать текст из документа: ${path.basename(f)}`);
    } else {
      body = read(f);
    }
    body = body.slice(0, Math.max(0, left));
    left -= body.length;
    parts.push(`Файл «${path.basename(f)}»:\n\`\`\`\n${body}\n\`\`\``);
    if (left <= 0) { parts.push('(дальше обрезано: слишком много текста)'); break; }
  }
  return parts.join('\n\n');
}

/** Normalizes a notebook name for matching, or extracts a direct notebook path/URL if given. */
function notebookUrlFor(target) {
  const raw = String(target || '').trim();
  if (!raw) return null;
  if (/^https:\/\/gemini\.google\.com\/(?:u\/\d+\/)?notebook\/[0-9a-f-]+/i.test(raw)) return raw;
  const m = raw.match(/(?:^|\/notebook\/)([0-9a-f]{8}-[0-9a-f-]{12,})$/i);
  return m ? `${GEMINI_BASE}/notebook/${m[1]}` : null;
}

/**
 * Opens the target Gemini notebook (default "genesis hub"): uses cached/direct URL when available,
 * otherwise navigates to /app, opens the sidebar "Блокноты" section, and selects the matching notebook.
 */
async function openNotebook(page, target, { pollMs = 1000, cache = notebookCache, requireSignIn = true } = {}) {
  const direct = notebookUrlFor(target);
  const key = String(target || '').replace(/\s+/g, ' ').trim().toLowerCase();
  const cached = direct || cache.get(key) || null;
  if (cached) {
    await page.goto(cached, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForSelector('rich-textarea .ql-editor', { timeout: 30000 });
    await pause(Math.min(pollMs, 1500));
    const landed = await page.evaluate(() => ({
      path: location.pathname,
      hasChip: Boolean(document.querySelector('gem-source-list-chip')),
    }));
    if (/^\/(?:u\/\d+\/)?notebook\//i.test(landed.path) || landed.hasChip) return cached; // /u/N/: the ntrxlm42 account
    cache.delete(key);
  }

  await page.goto(GEMINI_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForSelector('rich-textarea .ql-editor', { timeout: 30000 });
  if (requireSignIn) {
    const signedOut = await page.evaluate(() =>
      [...document.querySelectorAll('button[aria-label], a[aria-label]')].some((b) => /^(sign in|войти)$/i.test((b.getAttribute('aria-label') || '').trim()))
    );
    if (signedOut === true) {
      throw new Error('в окне Капри (Camoufox MAIN) не выполнен вход в Google на gemini.google.com — войди там один раз сам');
    }
  }

  // Wait for the main menu / sidebar toggle (position: fixed -> check bounding rect, not offsetParent)
  for (let i = 0; i < 12; i++) {
    const r = await page.evaluate((wantKey) => {
      const isVis = (el) => {
        const rect = el.getBoundingClientRect();
        const st = getComputedStyle(el);
        return rect.width > 0 && rect.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
      };
      const txt = (el) => String(el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
      const aria = (el) => String(el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
      const links = [...document.querySelectorAll('a[href*="/notebook/"]')].filter(isVis);
      const hit = links.find((a) => `${txt(a)} ${aria(a)}`.toLowerCase().includes(wantKey));
      if (hit) return { found: hit.href || hit.getAttribute('href') };
      const nbBtn = [...document.querySelectorAll('button, [role="button"]')].find((b) =>
        isVis(b) && /^(?:блокноты|notebooks|развернуть или свернуть раздел ["«]?(?:блокноты|notebooks)["»]?)$/i.test(aria(b) || txt(b))
      );
      if (nbBtn) {
        const createVisible = [...document.querySelectorAll('a[href*="/notebooks/create"]')].some(isVis);
        if (!createVisible && !links.length) nbBtn.click();
        return { sidebarOpen: true };
      }
      const menuBtn = [...document.querySelectorAll('button')].find((b) =>
        isVis(b) && /открыть боковую панель|главное меню|open side|main menu/i.test(aria(b))
      );
      if (menuBtn) { menuBtn.click(); return { toggledMenu: true }; }
      return { waiting: true };
    }, key);
    if (r?.found) {
      const full = r.found.startsWith('http') ? r.found : `${/^\/u\/\d+\//.test(r.found) ? 'https://gemini.google.com' : GEMINI_BASE}${r.found}`;
      cache.set(key, full);
      await page.goto(full, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await page.waitForSelector('rich-textarea .ql-editor', { timeout: 30000 });
      await pause(Math.min(pollMs, 1500));
      return full;
    }
    await pause(Math.min(pollMs, 800));
  }

  const foundNames = await page.evaluate(() => {
    const isVis = (el) => {
      const rect = el.getBoundingClientRect();
      const st = getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
    };
    return [...document.querySelectorAll('a[href*="/notebook/"]')]
      .filter(isVis)
      .map((a) => String(a.innerText || a.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim())
      .filter(Boolean)
      .slice(0, 12);
  });
  throw new Error(`в Gemini не найден блокнот «${target}»${foundNames.length ? ` (найдены: ${foundNames.join(' · ')})` : ''}`);
}

async function askIn(page, prompt, { chat = null, model = null, neon = false, notebook = DEFAULT_NOTEBOOK, task = null, files = [], clipboard = null, extract = null, timeoutMs = 0, pollMs = 1500, requireSignIn = true, stableTicks = 2, signal, onActivity, onSent } = {}) {
  signal?.throwIfAborted();
  const text = String(prompt || '').trim();
  if (!text) throw new Error('пустой вопрос');
  const attach = checkFiles(files);
  const id = chatId(chat);
  const asTask = task === true;
  const useNotebook = !id && !asTask && notebook !== false && notebook !== null && String(notebook).trim() !== '';
  if (id) {
    await page.goto(`${GEMINI_URL}/${id}`, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForSelector('rich-textarea .ql-editor', { timeout: 30000 });
  } else if (useNotebook) {
    await openNotebook(page, notebook, { pollMs, requireSignIn });
  } else {
    await page.goto(GEMINI_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForSelector('rich-textarea .ql-editor', { timeout: 30000 });
  }
  const state = () => page.evaluate(() => {
    const labels = [...document.querySelectorAll('button[aria-label]')].map((b) => b.getAttribute('aria-label') || '');
    const responses = [...document.querySelectorAll('model-response')];
    const last = responses.at(-1);
    const sw = document.querySelector('bard-mode-switcher');
    return {
      signedIn: !labels.some((l) => /^(sign in|войти)$/i.test(l.trim())),
      busy: labels.some((l) => /stop response|остановить/i.test(l)),
      count: responses.length,
      asked: document.querySelectorAll('user-query').length,
      text: last ? (last.querySelector('message-content') || last).innerText : '',
      path: location.pathname,
      model: sw ? sw.innerText.replace(/\s+/g, ' ').trim() : '',
    };
  });
  // a continued chat loads its history after the page: wait until it stops growing before counting
  let before = await state();
  if (id) {
    for (let i = 0, still = 0; i < 20 && still < 2; i++) {
      await pause(pollMs);
      const s = await state();
      still = s.count === before.count && s.count > 0 ? still + 1 : 0;
      before = s;
    }
  }
  if (requireSignIn && !before.signedIn) {
    throw new Error('в окне Капри (Camoufox MAIN) не выполнен вход в Google на gemini.google.com — войди там один раз сам');
  }
  // Hydrogen is default in notebook mode; Neon only on explicit flag/role.
  const effectiveModel = neon === true ? 'neon' : model;
  const resolveRole = (m) => {
    const raw = String(m || '').trim();
    return MODELS[raw.toLowerCase()] || MODELS[raw] || raw;
  };
  const want = effectiveModel ? resolveRole(effectiveModel) : (useNotebook ? MODELS.everyday : null);
  // Legacy Task mode only when explicitly requested with task: true (Google removed Task mode in Dec 2026)
  if (asTask && !id) {
    // its button shows up a few seconds after the page; since 2026-12 it may sit in the «Загрузка и инструменты»
    // (Upload and tools) menu and its «Другие инструменты» (More tools) submenu, as a chip or a menu item, or
    // show its name only in aria-label — look everywhere, open each menu once, never switch an already chosen
    // mode off, and name what is on the page if it is not there
    let on = false;
    let menuOpened = false;
    let moreOpened = false;
    let seenLabels = [];
    for (let i = 0; i < 12 && !on; i++) {
      await pause(1000);
      const r = await page.evaluate(([openMenu, openMore]) => {
        const TASK = /^(Задача|Task)$/i;
        const TOOLS = /^(?:(?:Загрузка|Upload) (?:и|and) )?(?:инструменты|tools)$/i; // «Загрузка и инструменты» since 2026-12
        const MORE = /^(?:Другие инструменты|More tools)$/i;
        const text = (x) => String(x.innerText || x.textContent || '').trim().replace(/\s+/g, ' ');
        const aria = (x) => String(x.getAttribute('aria-label') || '').trim();
        const items = [...document.querySelectorAll('button, [role="button"], [role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"], [role="option"], [role="tab"], [role="checkbox"], [role="switch"]')];
        const isTask = (x) => TASK.test(text(x)) || TASK.test(aria(x)) || /^(Задача|Task)\b/i.test(aria(x));
        // since late 2026 the Chat/Task buttons may be gone: the answer type is a setting, and the prompt box
        // then says «опишите задачу» / «describe a task» — that box already is a task
        const box = document.querySelector('rich-textarea [contenteditable], div[contenteditable="true"], textarea');
        const hint = box ? String(box.getAttribute('aria-label') || box.getAttribute('data-placeholder') || box.getAttribute('placeholder') || box.closest('[data-placeholder]')?.getAttribute('data-placeholder') || '').trim() : '';
        if (/задач|task/i.test(hint)) return { on: true };
        const b = items.find(isTask);
        if (b) {
          const chosen = ['aria-pressed', 'aria-checked', 'aria-selected'].some((a) => b.getAttribute(a) === 'true');
          if (!chosen) b.click();
          return { on: true };
        }
        if (openMenu) {
          const tools = items.find((x) => TOOLS.test(text(x)) || TOOLS.test(aria(x)));
          if (tools) { tools.click(); return { on: false, menu: true }; }
        }
        if (openMore) {
          const more = items.find((x) => MORE.test(text(x)) || MORE.test(aria(x)));
          if (more) { more.click(); return { on: false, more: true }; }
        }
        const labels = [...new Set(items.map((x) => (text(x) || aria(x)).slice(0, 30)).filter(Boolean))].slice(0, 40);
        if (hint) labels.unshift(`поле ввода: «${hint.slice(0, 60)}»`);
        return { on: false, labels };
      }, [!menuOpened, menuOpened && !moreOpened]);
      if (r === true || r?.on === true || (r && typeof r === 'object' && !('on' in r))) on = true;
      if (r?.menu) menuOpened = true;
      if (r?.more) moreOpened = true;
      if (Array.isArray(r?.labels)) seenLabels = r.labels;
    }
    // Dec 2026: Google dropped the Chat/Task choice from the page, and the plain chat still refuses everything
    // (checked 2026-12-03: «Я просто языковая модель…» even to «столица Франции?») — so fail loudly, naming the page
    if (!on) throw new Error(`у Gemini не нашлось режима «Задача» (в обычном чате веб-Gemini отказывает)${seenLabels.length ? ` — на странице: ${seenLabels.join(' · ')}` : ''}`);
    await pause(2500);
  }
  const MODEL_ALIASES = {
    Hydrogen: ['hydrogen', '4 hydrogen', 'повседневные дела', 'думающая', 'thinking'],
    Neon: ['neon', '4 neon', 'глубокий анализ', 'deep think', 'pro'],
    Carbon: ['carbon', '4 carbon', 'код и сложные задачи'],
  };
  const wantList = want ? (MODEL_ALIASES[want] || [want.toLowerCase()]) : [];
  if (want && !wantList.some((w) => String(before.model || '').toLowerCase().includes(w))) {
    // the page wires its switcher a moment after it shows: open the menu until its items are there
    let opened = false;
    for (let i = 0; i < 4 && !opened; i++) {
      await pause(1500);
      await page.evaluate(() => { const b = document.querySelector('bard-mode-switcher button'); if (b) b.click(); });
      await pause(1200);
      opened = await page.evaluate(() => document.querySelectorAll('[role=menuitemradio], [role=menuitem], [role=option], mat-option').length > 0);
    }
    const pickRes = await page.evaluate((aliases) => {
      const isVis = (e) => {
        const r = e.getBoundingClientRect();
        const st = getComputedStyle(e);
        return (e.offsetParent !== null || (r.width > 0 && r.height > 0)) && st.visibility !== 'hidden' && st.display !== 'none';
      };
      const items = [...document.querySelectorAll('[role=menuitemradio], [role=menuitem], [role=option], mat-option, button')]
        .filter((e) => isVis(e) && (e.innerText || e.textContent || '').trim());
      const menuLabels = [...document.querySelectorAll('[role=menuitemradio], [role=menuitem], [role=option], mat-option')]
        .map((e) => (e.innerText || e.textContent || '').replace(/\s+/g, ' ').trim())
        .filter(Boolean);
      const item = items.find((e) => {
        const txt = (e.innerText || e.textContent || '').replace(/\s+/g, ' ').toLowerCase();
        return aliases.some((a) => txt.includes(a));
      });
      if (!item) return { ok: false, labels: menuLabels.slice(0, 8) };
      item.click();
      return { ok: true, labels: menuLabels.slice(0, 8) };
    }, wantList);
    if (!pickRes.ok) {
      await page.keyboard.press('Escape');
      const seen = pickRes.labels.length ? ` (найдено: ${pickRes.labels.join(', ')})` : '';
      throw new Error(`в меню Gemini нет модели «${want}»${seen}`);
    }
    // the switch settles a few seconds after the click: a question sent before it hangs and is dropped
    let settledModel = '';
    let switched = false;
    for (let i = 0; i < 10; i++) {
      await pause(1000);
      settledModel = await page.evaluate(() => ((document.querySelector('bard-mode-switcher') || {}).innerText || '').replace(/\s+/g, ' ').trim().toLowerCase());
      if (wantList.some((a) => settledModel.includes(a))) {
        switched = true;
        if (i >= 2) break;
      }
    }
    await page.keyboard.press('Escape').catch(() => {});
    if (!switched) {
      throw new Error(`не удалось переключить модель Gemini на «${want}» (сейчас: «${settledModel || 'неизвестно'}»)`);
    }
    await pause(1500);
  }
  // files. Gemini ignores files set into its upload fields by automation, so: images go in as a real
  // Ctrl+V from the Windows clipboard (what was on it is put back after); text, code and documents go
  // into the question itself (documents as text, through MarkItDown)
  const { images, inline } = splitFiles(attach);
  const endAttachments = activityPhase(attach.length ? onActivity : null, 'attachments');
  let full = text;
  if (inline.length) full = `${text}\n\n${await inlineFiles(inline, { extract })}`;
  if (images.length) {
    if (!clipboard) throw new Error('картинки передаются через буфер обмена — он здесь недоступен');
    const kept = await clipboard.save();
    try {
      for (const img of images) {
        const before2 = await page.evaluate(() => document.querySelectorAll('uploader-file-preview, gem-media-attachment').length);
        await clipboard.putImage(img);
        await page.click('rich-textarea .ql-editor');
        await page.keyboard.down('Control');
        await page.keyboard.press('v');
        await page.keyboard.up('Control');
        let taken = false;
        for (let i = 0; i < 20 && !taken; i++) {
          await pause(pollMs);
          taken = await page.evaluate((n) => document.querySelectorAll('uploader-file-preview, gem-media-attachment').length > n, before2);
        }
        if (!taken) throw new Error(`Gemini не принял картинку: ${path.basename(img)}`);
      }
      await pause(1500); // its upload of the last one
    } finally {
      await clipboard.restore(kept);
    }
  }
  // the prompt goes in as one paste-like insert (typing it key by key would take minutes for a long one);
  // sent, then checked: your question must show up in the chat, else it is put in and sent once more
  // Gemini keeps a draft in its box across reloads: whatever is there that isn't this question goes first
  const send = async () => {
    signal?.throwIfAborted();
    await page.click('rich-textarea .ql-editor');
    await page.evaluate((t) => {
      const ed = document.querySelector('rich-textarea .ql-editor');
      ed.focus();
      const norm = (s) => s.replace(/\s+/g, ' ').trim();
      if (norm(ed.innerText) === norm(t)) return; // already ours (a retry)
      document.execCommand('selectAll', false, null);
      document.execCommand('delete', false, null);
      document.execCommand('insertText', false, t);
    }, full);
    await pause(400);
    signal?.throwIfAborted();
    const clicked = await page.evaluate(() => {
      const b = [...document.querySelectorAll('button[aria-label]')].find((x) => /send message|отправить/i.test(x.getAttribute('aria-label') || ''));
      if (b && !b.disabled) { b.click(); return true; }
      return false;
    });
    if (!clicked) {
      signal?.throwIfAborted();
      await page.keyboard.press('Enter');
    }
  };
  endAttachments();
  const endGeneration = activityPhase(onActivity, 'generation');
  await send();
  const checkStop = async (busy) => {
    if (!signal?.aborted) return;
    if (busy) {
      await page.evaluate(() => {
        [...document.querySelectorAll('button[aria-label]')]
          .find((button) => /stop response|остановить/i.test(button.getAttribute('aria-label') || ''))?.click();
      }).catch(() => {});
    }
    signal.throwIfAborted();
  };
  let went = false;
  for (let i = 0; i < 3 && !went; i++) {
    for (let w = 0; w < 8 && !went; w++) {
      await pause(pollMs);
      const s = await state();
      await checkStop(s.busy && s.asked > before.asked);
      went = s.asked > before.asked || s.busy || s.count > before.count;
    }
    if (!went && i < 2) await send();
  }
  if (!went) throw new Error('вопрос не ушёл в Gemini (кнопка отправки не сработала)');
  onSent?.();
  // done: a new answer is there, Gemini no longer shows "Stop", and its text stopped changing.
  // dropped: the question showed up, then vanished with no answer (Gemini's Argon does that to some
  // plain-text questions after minutes of "thinking") — said at once, so the caller can ask another model
  const started = Date.now();
  let prev = null;
  let same = 0;
  let seen = false;
  let endVerification;
  while (!timeoutMs || Date.now() - started < timeoutMs) {
    await pause(pollMs);
    const s = await state();
    await checkStop(s.busy && (seen || s.asked > before.asked));
    if (s.asked > before.asked || s.busy) seen = true;
    if (seen && !s.busy && s.asked <= before.asked && s.count <= before.count) {
      const err = new Error(`Gemini сбросил вопрос без ответа (${s.model || want || 'модель'})`);
      err.code = 'DROPPED';
      throw err;
    }
    if (s.count > before.count && !s.busy && s.text.trim()) {
      if (!endVerification) {
        endGeneration();
        endVerification = activityPhase(onActivity, 'responseReady');
      }
      same = s.text === prev ? same + 1 : 0;
      if (same >= stableTicks - 1 && s.text === prev) {
        const answer = s.text.replace(/(?:\s*\n\s*image_[0-9a-f]+\.\w+)+\s*$/i, '').trim(); // pasted images' names, shown under it
        endVerification();
        return { answer, chat: chatId(s.path), model: s.model, signedIn: s.signedIn };
      }
    }
    prev = s.text;
  }
  throw new Error('Gemini не ответил за отведённое время');
}

/**
 * One question at a time across her (and your agents'), a pause between them, in Gemini's lasting tab.
 * open(): a session of her MAIN window (browser.openSession) with withKept() and close().
 */
function ask(prompt, { open, chat, model, neon = false, files, minGapMs = 4000, onQuota, ...rest } = {}) {
  const run = async () => {
    rest.signal?.throwIfAborted();
    const wait = lastAt + minGapMs - Date.now();
    if (wait > 0) await pause(wait);
    rest.signal?.throwIfAborted();
    const s = await open();
    const inTab = (m, extra = {}) => {
      const go = async (page) => {
        const said = await askIn(page, prompt, { chat, model: m, neon, files, ...rest, ...extra });
        if (onQuota && s.attached && !rest.signal?.aborted) {
          const windows = await readUsageIn(page).catch(() => []);
          if (windows.length) onQuota(windows);
        }
        return said;
      };
      return s.withKept ? s.withKept(GEMINI_TAB, GEMINI_URL, go) : s.withTab(go);
    };
    const requested = neon === true ? 'neon' : model;
    const resolved = requested ? (MODELS[String(requested).toLowerCase()] || MODELS[requested] || String(requested)) : MODELS.everyday;
    try {
      try {
        return await inTab(model);
      } catch (err) {
        // Neon/other dropped it: Hydrogen answers instead, and the answer says so
        if (err.code !== 'DROPPED' || resolved === MODELS.everyday) throw err;
        const said = await inTab('everyday', { neon: false });
        return { ...said, fellBack: `${resolved} сбросил вопрос — ответил ${MODELS.everyday}` };
      }
    } finally {
      lastAt = Date.now();
      await s.close();
    }
  };
  return enqueue(run);
}

/**
 * Two (or more) Web Gemini models at once, as ONE item of the queue and ONE session of her MAIN window:
 * the first model in the lasting tab, the others each in a passing tab of the same session, opened only
 * after the first question went out (a model picked in a fresh tab can't switch the first one mid-send).
 * Returns one ask(prompt, extra) per model; the job starts when all of them were called (or after
 * gatherMs). A call after the start runs as an ordinary ask().
 */
function pair(models, { open, minGapMs = 4000, onQuota, signal, gatherMs = 3000, ...rest } = {}) {
  const calls = new Map();
  let started = false;
  let timer = null;
  const start = () => {
    if (started) return;
    started = true;
    clearTimeout(timer);
    const jobs = models.filter((m) => calls.has(m)).map((m) => ({ model: m, ...calls.get(m) }));
    const settle = (job, p) => p.then(job.resolve, job.reject);
    enqueue(async () => {
      const wait = lastAt + minGapMs - Date.now();
      if (wait > 0) await pause(wait);
      signal?.throwIfAborted();
      const s = await open();
      try {
        const [first, ...others] = jobs;
        let sent;
        const firstSent = new Promise((r) => { sent = r; });
        const ask = (page, job, extra = {}) => askIn(page, job.prompt, { model: job.model, signal, ...rest, ...job.extra, ...extra });
        const one = (s.withKept ? s.withKept(GEMINI_TAB, GEMINI_URL, (page) => ask(page, first, { onSent: sent })) : s.withTab((page) => ask(page, first, { onSent: sent })))
          .finally(() => sent());
        settle(first, one);
        const rest2 = others.map((job) => {
          const p = firstSent.then(() => { signal?.throwIfAborted(); return s.withTab((page) => ask(page, job)); });
          settle(job, p);
          return p;
        });
        await Promise.allSettled([one, ...rest2]);
        if (onQuota && s.attached && s.withKept && !signal?.aborted) {
          const windows = await s.withKept(GEMINI_TAB, GEMINI_URL, (page) => readUsageIn(page)).catch(() => []);
          if (windows.length) onQuota(windows);
        }
      } finally {
        lastAt = Date.now();
        await s.close();
      }
    }).catch((err) => { for (const job of jobs) job.reject(err); });
  };
  return models.map((model) => (prompt, extra = {}) => {
    if (started) return ask(prompt, { open, model, minGapMs, onQuota, signal, ...rest, ...extra });
    return new Promise((resolve, reject) => {
      calls.set(model, { prompt, extra, resolve, reject });
      if (calls.size === models.length) start();
      else if (!timer) timer = setTimeout(start, gatherMs);
    });
  });
}

/** The Windows clipboard through Electron, for pasting images; what was on it is kept and put back. */
// (this Electron's clipboard is the async web one: read/write with ClipboardItem, as main.js uses it)
function electronClipboard() {
  const { clipboard, nativeImage, ClipboardItem } = require('electron');
  return {
    save: async () => {
      const items = clipboard.read ? await clipboard.read().catch(() => null) : null;
      const text = await Promise.resolve(clipboard.readText()).catch(() => '');
      return { items, text };
    },
    putImage: async (file) => {
      const img = nativeImage.createFromPath(file);
      if (img.isEmpty()) throw new Error(`не читается как картинка: ${path.basename(file)}`);
      await clipboard.write([new ClipboardItem({ 'image/png': new Blob([img.toPNG()], { type: 'image/png' }) })]);
    },
    restore: async (kept) => {
      if (kept && kept.items && kept.items.length) {
        try { await clipboard.write(kept.items); return; } catch { /* fall back to its text */ }
      }
      await Promise.resolve(clipboard.writeText(String((kept && kept.text) || ''))).catch(() => {});
    },
  };
}

module.exports = { ask, askIn, openNotebook, pair, readUsage, chatId, checkFiles, splitFiles, inlineFiles, electronClipboard, MODELS, GEMINI_URL, GEMINI_TAB, DEFAULT_NOTEBOOK, clearNotebookCache: () => notebookCache.clear() };
