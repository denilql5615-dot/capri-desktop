'use strict';

// Web Claude (claude.ai) in Camoufox MAIN: independent of Claude Code CLI OAuth.
// Shares the same browser-session pattern as gemini.js: reads usage from claude.ai and acts as
// a fallback chat runner when CLI OAuth drops.

const { parseOAuthUsagePayload } = require('./claude-auth');
const { parseUsage: parseCliUsage } = require('./quota-claude');
const { activityPhase } = require('./activity-phase');

const CLAUDE_URL = 'https://claude.ai/new';
const CLAUDE_USAGE_URL = 'https://claude.ai/settings/usage';
const CLAUDE_TAB = /^https:\/\/claude\.ai\/(?:new|chat\/|settings\/usage|$)/i;
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

let queue = Promise.resolve();
let pending = 0;
let lastAt = 0;

function enqueue(run) {
  pending += 1;
  const p = queue.then(run).finally(() => { pending -= 1; });
  queue = p.catch(() => {});
  return p;
}

function chatId(value) {
  const m = String(value || '').match(/(?:\/chat\/)?([0-9a-f]{8}-[0-9a-f-]{12,})\b/i);
  return m ? m[1] : null;
}

function parseClaudeWebUsageText(text, now = new Date()) {
  const normalized = String(text || '')
    .replace(/Weekly limits?|All models|Недельный лимит|Все модели/gi, 'Current week (all models)')
    .replace(/Текущая сессия|Current session/gi, 'Current session')
    .replace(/Сброс(?:ится)?\s+/gi, 'Resets ')
    .replace(/использовано\s*(\d{1,3})\s*%/gi, '$1% used');
  return parseCliUsage(normalized, now);
}

async function readUsageIn(page) {
  const url = String(page.url?.() || '');
  if (!/^https:\/\/claude\.ai\//i.test(url)) {
    await page.goto(CLAUDE_URL, { waitUntil: 'domcontentloaded', timeout: 15000 });
    await pause(1200);
  }
  const currentUrl = String(page.url?.() || '');
  if (/\/login|\/oauth/i.test(currentUrl)) return [];

  const apiPayload = await page.evaluate(async () => {
    try {
      const orgRes = await fetch('/api/organizations', { credentials: 'include' });
      if (!orgRes.ok) return null;
      const orgs = await orgRes.json();
      const list = Array.isArray(orgs) ? orgs : [];
      const org = list.find((o) => o?.capabilities?.includes?.('chat')) || list[0];
      const orgId = org?.uuid || org?.id;
      if (!orgId) return null;
      const usageRes = await fetch(`/api/organizations/${encodeURIComponent(orgId)}/usage`, { credentials: 'include' });
      if (!usageRes.ok) return null;
      return await usageRes.json();
    } catch {
      return null;
    }
  }).catch(() => null);

  const apiWindows = parseOAuthUsagePayload(apiPayload);
  if (apiWindows.length) return apiWindows;

  const previous = String(page.url?.() || CLAUDE_URL);
  try {
    await page.goto(CLAUDE_USAGE_URL, { waitUntil: 'domcontentloaded', timeout: 12000 });
    await pause(1500);
    if (/\/login|\/oauth/i.test(String(page.url?.() || ''))) return [];
    const text = await page.evaluate(() => document.body?.innerText || '').catch(() => '');
    return parseClaudeWebUsageText(text);
  } finally {
    if (previous && previous !== CLAUDE_USAGE_URL) {
      await page.goto(previous, { waitUntil: 'domcontentloaded', timeout: 8000 }).catch(() => {});
    }
  }
}

function readUsage(open) {
  if (pending) return Promise.resolve(null);
  return enqueue(async () => {
    const session = await open();
    try {
      if (!session.attached) return null;
      const windows = await session.withKept(CLAUDE_TAB, CLAUDE_URL, readUsageIn);
      return windows.length ? { windows, checkedAt: Date.now() } : null;
    } finally {
      await session.close();
    }
  });
}

async function askIn(page, prompt, { chat = null, timeoutMs = 0, pollMs = 1500, stableTicks = 2, signal, onActivity } = {}) {
  signal?.throwIfAborted();
  const text = String(prompt || '').trim();
  if (!text) throw new Error('пустой вопрос');
  const id = chatId(chat);
  await page.goto(id ? `https://claude.ai/chat/${id}` : CLAUDE_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await pause(1200);

  const loginCheck = await page.evaluate(() => {
    const href = location.pathname || '';
    const title = document.title || '';
    const hasComposer = Boolean(document.querySelector('div.ProseMirror[contenteditable="true"], [contenteditable="true"][role="textbox"], fieldset [contenteditable="true"]'));
    return { href, title, hasComposer };
  });
  if (/\/login|\/oauth/i.test(loginCheck.href) || (!loginCheck.hasComposer && /sign in|log in|verify you are human|just a moment/i.test(loginCheck.title))) {
    throw new Error('в окне Капри (Camoufox MAIN) не выполнен вход на claude.ai — войди там один раз сам');
  }

  const COMPOSER = 'div.ProseMirror[contenteditable="true"], [contenteditable="true"][role="textbox"], fieldset [contenteditable="true"]';
  await page.waitForSelector(COMPOSER, { timeout: 25000 });

  const state = () => page.evaluate((composerSel) => {
    const responses = [...document.querySelectorAll('[data-is-streaming], .font-claude-response, .font-claude-message, [data-testid="assistant-message"]')];
    const last = responses.at(-1);
    const stopBtn = [...document.querySelectorAll('button[aria-label], button')].find((b) =>
      /stop response|остановить/i.test(`${b.getAttribute('aria-label') || ''} ${b.innerText || ''}`));
    const streaming = responses.some((r) => r.getAttribute('data-is-streaming') === 'true');
    const userTurns = document.querySelectorAll('[data-testid="user-message"], .font-user-message').length;
    return {
      busy: Boolean(stopBtn) || streaming,
      count: responses.length,
      asked: userTurns,
      text: last ? (last.innerText || '') : '',
      path: location.pathname,
      hasComposer: Boolean(document.querySelector(composerSel)),
    };
  }, COMPOSER);

  const before = await state();
  const endGeneration = activityPhase(onActivity, 'generation');

  const send = async () => {
    signal?.throwIfAborted();
    await page.click(COMPOSER);
    await page.evaluate((sel, t) => {
      const ed = document.querySelector(sel);
      if (!ed) return;
      ed.focus();
      document.execCommand('selectAll', false, null);
      document.execCommand('delete', false, null);
      document.execCommand('insertText', false, t);
    }, COMPOSER, text);
    await pause(400);
    signal?.throwIfAborted();
    const clicked = await page.evaluate(() => {
      const b = document.querySelector('button[data-testid="send-button"]')
        || [...document.querySelectorAll('button[aria-label]')].find((x) => /send message|отправить/i.test(x.getAttribute('aria-label') || ''));
      if (b && !b.disabled) { b.click(); return true; }
      return false;
    });
    if (!clicked) await page.keyboard.press('Enter');
  };

  await send();

  let went = false;
  for (let w = 0; w < 12 && !went; w++) {
    await pause(pollMs);
    signal?.throwIfAborted();
    const s = await state();
    went = s.asked > before.asked || s.busy || s.count > before.count;
  }
  if (!went) throw new Error('вопрос не ушёл в Web Claude (claude.ai)');

  const started = Date.now();
  let prev = null;
  let same = 0;
  while (!timeoutMs || Date.now() - started < timeoutMs) {
    await pause(pollMs);
    if (signal?.aborted) {
      await page.evaluate(() => {
        [...document.querySelectorAll('button[aria-label], button')].find((b) =>
          /stop response|остановить/i.test(`${b.getAttribute('aria-label') || ''} ${b.innerText || ''}`))?.click();
      }).catch(() => {});
      signal.throwIfAborted();
    }
    const s = await state();
    if (s.count > before.count && !s.busy && s.text.trim()) {
      same = s.text === prev ? same + 1 : 0;
      if (same >= stableTicks - 1 && s.text === prev) {
        endGeneration();
        return { answer: s.text.trim(), chat: chatId(s.path), model: 'claude-web', signedIn: true };
      }
    }
    prev = s.text;
  }
  throw new Error('Web Claude не ответил за отведённое время');
}

function ask(prompt, { open, chat, minGapMs = 4000, ...rest } = {}) {
  const run = async () => {
    rest.signal?.throwIfAborted();
    const wait = lastAt + minGapMs - Date.now();
    if (wait > 0) await pause(wait);
    rest.signal?.throwIfAborted();
    const s = await open();
    try {
      const go = (page) => askIn(page, prompt, { chat, ...rest });
      return s.withKept ? await s.withKept(CLAUDE_TAB, CLAUDE_URL, go) : await s.withTab(go);
    } finally {
      lastAt = Date.now();
      await s.close();
    }
  };
  return enqueue(run);
}

module.exports = {
  CLAUDE_URL,
  CLAUDE_TAB,
  CLAUDE_USAGE_URL,
  chatId,
  parseClaudeWebUsageText,
  readUsageIn,
  readUsage,
  askIn,
  ask,
};
