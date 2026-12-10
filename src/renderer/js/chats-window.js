// Her Chats window (chats.html): your conversations with her (main.js keeps them in chats.json), the
// list on the left, the one picked on the right, a search over both, and a line to talk to her. What
// you type goes to her chat on the overlay (chat.js): the same brain, Claude and Codex named, her looks,
// her questions before an action on your PC (answered here with buttons). What was said is put in as
// text, never as markup: it can hold anything, a page's text she read out included.

import { appendHubText } from './hub-links.js';
import { renderArtifacts, guessKindFromName, splitMediaSegments } from './artifact-cards.js';
import { openStylesLibrary } from './styles-library.js';
import { brandSvg } from './brand-logos.js';
import { speechParts } from './listen.js';
import { initDesktopLiveCall } from './call-ui.js';
import {
  attachSlashMenu,
  openCatalogModal,
  openActiveCatalog,
  registerCatalogTarget,
  bindQuickSkillToggles,
  isInstantSlashCommand,
  parseLeadingSlash,
  ensureSlashDock,
  showSlashCard,
  showSlashConfirm,
  normalizeSlashAction,
  extractContextPct,
  renderSlashStatePills,
} from './slash-menu.js';

const T = {
  ru: {
    title: 'Чаты', search: 'Поиск по чатам…', empty: 'Пока пусто: напиши ей внизу.', none: 'Ничего не нашлось.',
    you: 'Ты', her: 'Capri', messages: (n) => `${n} сообщ.`, today: 'Сегодня', yesterday: 'Вчера',
    newChat: 'Новый чат', live: 'Сейчас', placeholder: 'Напиши ей…', send: 'Отправить', stop: 'Стоп', mic: 'Голос',
    copy: 'Копировать', copied: 'Скопировано', speak: 'Озвучить', del: 'Удалить', delSure: 'Удалить навсегда?',
    resumeNote: 'Это старый чат: она его не помнит.', resume: 'Продолжить этот чат',
    newNote: 'Новый чат: она начнёт с чистого листа.', yes: 'Да', hour: 'На час', no: 'Нет', typing: 'печатает…',
    busy: 'Она ещё отвечает: подожди или нажми «Стоп».', closed: 'Не получилось открыть её чат: она занята чем-то важным. Попробуй ещё раз.',
    researchPrompt: 'Введите тему исследования…', researching: 'Облачные агенты исследуют тему…',
    stopping: 'Останавливаю исследование…', stopped: 'Исследование остановлено.',
    chatMode: 'Чат', privateMode: 'Приват', taskMode: 'Задача', temporary: 'Временный чат', localWorking: 'Локальная модель отвечает…',
    localStopping: 'Останавливаю ответ…', localStopped: 'Ответ остановлен.',
    webTool: 'Поиск в сети', pimTool: 'Почта и календарь', checking: 'Запрашиваю данные…',
  },
  en: {
    title: 'Chats', search: 'Search chats…', empty: 'Nothing yet: write to her below.', none: 'Nothing found.',
    you: 'You', her: 'Capri', messages: (n) => `${n} msg`, today: 'Today', yesterday: 'Yesterday',
    newChat: 'New chat', live: 'Now', placeholder: 'Write to her…', send: 'Send', stop: 'Stop', mic: 'Voice',
    copy: 'Copy', copied: 'Copied', speak: 'Speak', del: 'Delete', delSure: 'Delete for good?',
    resumeNote: 'An old chat: she doesn’t remember it.', resume: 'Continue this chat',
    newNote: 'A new chat: she starts with a clean slate.', yes: 'Yes', hour: 'For an hour', no: 'No', typing: 'typing…',
    busy: 'She’s still answering: wait, or press Stop.', closed: 'Couldn’t open her chat: she’s busy with something important. Try again.',
    researchPrompt: 'Enter a research topic…', researching: 'Cloud agents are researching…',
    stopping: 'Stopping research…', stopped: 'Research stopped.',
    chatMode: 'Chat', privateMode: 'Private', taskMode: 'Task', temporary: 'Temporary chat', localWorking: 'Local model is answering…',
    localStopping: 'Stopping reply…', localStopped: 'Reply stopped.',
    webTool: 'Web search', pimTool: 'Mail and calendar', checking: 'Fetching results…',
  },
};
const lang = new URLSearchParams(location.search).get('lang') || 'en';
const t = T[lang] || T.en;
document.documentElement.lang = lang;

const host = window.host;
const $ = (sel) => document.querySelector(sel);
const listEl = $('.chats__list');
const linesEl = $('.log__lines');
const emptyEl = $('.chats__empty');
const search = $('.chats__search');
const input = $('.log__input');
const sendBtn = $('.log__send');
const delBtn = $('.log__delete');
const hintEl = $('.log__hint');

$('.hud__title').textContent = t.title;
$('.hud__new').textContent = t.newChat;
search.placeholder = t.search;
input.placeholder = t.placeholder;
$('.log__mic').textContent = t.mic;
$('.log__live').textContent = t.live;
$('.log__resume-note').textContent = t.resumeNote;
$('.log__resume-go').textContent = t.resume;

let chats = [];
let live = null;      // the chat your next message goes into (null: a new one)
let current = null;   // the one shown: a chat's id, or null for "new chat"
let following = true; // showing the live chat: a new message there keeps it shown
let busy = false;     // she's answering
let chatMode = 'capri';
let temporary = false;
let toolBusy = false;
let toolStopping = false;
let showNsfw = false;
let sourceFilter = 'local'; // 'local' | 'gemini' | 'gemini-web' | 'claude' | 'codex'
let chatView = 'active';    // 'active' | 'archived' | 'service' (subagent and review runs) | 'trash'
let trashItems = [];
const viewButtons = document.querySelectorAll('[data-chat-view]');
let cloudSessions = [];
let currentCloudId = null;
let cloudMessages = [];
let cloudHistoryTicket = 0;
const sourceButtons = document.querySelectorAll('[data-chat-source]');
const exportBtn = $('.log__export');
const CLOUD_SOURCE_LABELS = {
  gemini: 'Antigravity',
  'gemini-web': 'Web Gemini',
  claude: 'Claude',
  codex: 'Codex',
};
const drafts = new Map();
const toolTurns = new Map();
const modeItems = document.querySelectorAll('[data-chat-mode]:not([data-chat-mode="agents"])');
const temporaryItem = $('[data-plus-action="temporary"]');
const imageItem = $('[data-plus-action="images"]');
const connectedItems = document.querySelectorAll('[data-plus-action="search"], [data-plus-action="pim"]');
const imageInput = $('.log__images');
const imageList = $('.log__image-list');
let attachedImages = [];
let attachedFiles = [];
let imageSelection = 0;
const toolKey = () => temporary ? `${chatMode}-temporary` : chatMode;
const usesTool = () => chatMode !== 'capri' || temporary;
const readOnlyTool = () => chatMode === 'search' || chatMode === 'pim';
const connectedTool = () => chatMode === 'research' || readOnlyTool();
const modeLabels = {
  capri: t.chatMode, private: t.privateMode, task: t.taskMode, nsfw: '18+',
  research: 'Deep Research', search: t.webTool, pim: t.pimTool,
};
const modeLabel = () => modeLabels[chatMode];
const attachActivity = connectAgentActivity(host, linesEl, () => usesTool() ? `tool:${toolKey()}` : current, host.onChatActivity);
let streamed = '';    // her answer as it comes
let streamedThinking = '';
let localCatalog = null;
let localMenuFamily = null; // null = top level (Auto + families), else family id ('gemma'|'qwen'|'inkling')
let asking = null;    // her question before an action on your PC: { line, grantable }
let sure = false;     // delete clicked once
let slashState = {};
let contextPct = null;
let slashMenu = null;
let quickSkills = null;
const composeEl = $('.log__compose');
const logMainEl = linesEl.closest('.log');
const slashDock = ensureSlashDock(logMainEl, composeEl);
const logMetaEl = $('.log__meta');
mountQuotaStrip(logMetaEl, { local: true });

function currentHistory() {
  if (usesTool()) {
    const turn = toolTurns.get(toolKey());
    return [turn?.question, turn?.answer].filter(Boolean).map((m) => ({ role: m.role, content: m.content }));
  }
  const chat = chats.find((c) => c.id === current);
  return (chat?.messages || []).map((m) => ({ role: m.role, content: m.content }));
}

function estimateContextPct() {
  if (Number.isFinite(contextPct)) return contextPct;
  const hist = currentHistory();
  if (!hist.length) return 0;
  const chars = hist.reduce((acc, m) => acc + String(m.content || '').length, 0);
  return Math.min(100, Math.round((chars / 4 / 32768) * 100));
}

function lastAssistantReply() {
  const hist = currentHistory();
  for (let i = hist.length - 1; i >= 0; i--) {
    if (hist[i].role === 'assistant' && hist[i].content) return hist[i].content;
  }
  return '';
}

function lastUserMessage() {
  const hist = currentHistory();
  for (let i = hist.length - 1; i >= 0; i--) {
    if (hist[i].role === 'user' && hist[i].content) return hist[i].content;
  }
  return '';
}

function applySlashState(nextState) {
  if (!nextState || typeof nextState !== 'object') return;
  slashState = { ...slashState, ...nextState };
  const hud = document.querySelector('.hud');
  if (hud && typeof slashState.focus === 'boolean') {
    hud.classList.toggle('is-slash-focus', slashState.focus);
  }
  renderSlashStatePills(logMetaEl, slashState);
}

const time = (at) => new Date(at).toLocaleTimeString(lang, { hour: '2-digit', minute: '2-digit' });
function day(at) {
  const d = new Date(at);
  const days = Math.round((new Date().setHours(0, 0, 0, 0) - new Date(at).setHours(0, 0, 0, 0)) / 86400000);
  if (days === 0) return t.today;
  if (days === 1) return t.yesterday;
  return d.toLocaleDateString(lang, { day: 'numeric', month: 'short', ...(d.getFullYear() !== new Date().getFullYear() && { year: 'numeric' }) });
}

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(label, cls, onClick) {
  const b = el('button', `panel__action ${cls || ''}`.trim(), label);
  b.type = 'button';
  b.addEventListener('click', onClick);
  return b;
}

// the words searched for, marked in a line of text (built from text nodes, never innerHTML)
function marked(text, query) {
  const frag = document.createDocumentFragment();
  if (!query) {
    frag.append(text);
    return frag;
  }
  const lower = text.toLowerCase();
  let from = 0;
  for (let at = lower.indexOf(query); at !== -1; at = lower.indexOf(query, from)) {
    frag.append(text.slice(from, at), el('mark', '', text.slice(at, at + query.length)));
    from = at + query.length;
  }
  frag.append(text.slice(from));
  return frag;
}

const query = () => search.value.trim().toLowerCase();
const matches = (chat, q) => !q || (chat.title || '').toLowerCase().includes(q)
  || (Array.isArray(chat.messages) && chat.messages.some((m) => String(m.content || '').toLowerCase().includes(q)));

function sourceBadge(item) {
  if (item.source === 'genesis-src') return 'genesis-src';
  if (item.source === 'altair' || item.source === 'council') return item.source === 'council' ? 'Совет' : 'Альта';
  return 'Hub';
}

const inView = (item) => chatView === 'archived' ? Boolean(item.archived)
  : chatView === 'service' ? !item.archived && item.origin === 'agent'
  : !item.archived && item.origin !== 'agent';

// the lists come back through chats:changed (main.js setChatState)
async function changeState(id, kind, state) {
  try {
    await host.chatsSetState({ id, kind, state });
    if (state === 'deleted' && id === currentCloudId) {
      currentCloudId = null;
      cloudMessages = [];
      renderLog();
    }
  } catch (err) {
    hintEl.textContent = String(err?.message || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
  }
}

// sure: for what can't be undone, the first click only asks
function actButton(label, onClick, danger = false, sure = false) {
  const b = el('button', `panel__action${danger ? ' is-danger' : ''}`, label);
  b.type = 'button';
  let asked = false;
  b.addEventListener('click', (event) => {
    event.stopPropagation();
    if (sure && !asked) {
      asked = true;
      b.textContent = `${label}?`;
      return;
    }
    onClick();
  });
  return b;
}

// archive / bin row under a chat in the list
function chatActs(id, kind, archived) {
  const acts = el('div', 'chats__acts');
  acts.append(
    actButton(archived ? 'Из архива' : 'В архив', () => changeState(id, kind, archived ? 'active' : 'archived')),
    actButton('В корзину', () => changeState(id, kind, 'deleted'), true),
  );
  return acts;
}

async function loadTrash() {
  if (typeof host?.chatsTrash !== 'function') return;
  trashItems = await host.chatsTrash().catch(() => trashItems);
  if (chatView === 'trash') renderList();
}

// the bin: 30 days, then gone; restore or forget each, or all of this source at once
function renderTrash(q) {
  const pool = trashItems.filter((x) => (sourceFilter === 'local' ? x.kind === 'local' : x.agent === sourceFilter));
  const shown = pool.filter((x) => !q || String(x.title || '').toLowerCase().includes(q));
  const rows = shown.map((x) => {
    const item = el('li', 'chats__item is-binned');
    const when = el('div', 'chats__when');
    const left = Math.max(0, Math.ceil((x.purgeAt - Date.now()) / 86400000));
    when.append(el('span', '', `удалён ${day(x.deletedAt)}`), el('span', 'chats__n', `ещё ${left} дн.`));
    const title = el('div', 'chats__title');
    title.append(marked(x.title || 'Без названия', q));
    const acts = el('div', 'chats__acts');
    acts.append(
      actButton('Восстановить', () => changeState(x.id, x.kind, 'restore')),
      actButton('Удалить навсегда', () => changeState(x.id, x.kind, 'purge'), true, true),
    );
    item.append(when, title, acts);
    return item;
  });
  if (shown.length > 1) {
    const all = el('li', 'chats__item is-binned');
    const acts = el('div', 'chats__acts');
    acts.append(actButton(`Очистить корзину (${shown.length})`, async () => {
      for (const x of shown) await host.chatsSetState({ id: x.id, kind: x.kind, state: 'purge' }).catch(() => {});
    }, true, true));
    all.append(acts);
    rows.push(all);
  }
  listEl.replaceChildren(...rows);
  emptyEl.hidden = shown.length > 0;
  emptyEl.textContent = pool.length ? t.none : 'Корзина пуста.';
  $('.hud__count').textContent = pool.length ? String(pool.length) : '';
}

function renderList() {
  const q = query();
  for (const b of sourceButtons) {
    const active = b.dataset.chatSource === sourceFilter;
    b.classList.toggle('is-primary', active);
    b.setAttribute('aria-pressed', String(active));
  }
  for (const b of viewButtons) {
    const active = b.dataset.chatView === chatView;
    b.classList.toggle('is-primary', active);
    b.setAttribute('aria-pressed', String(active));
  }
  if (chatView === 'trash') return renderTrash(q);
  if (sourceFilter !== 'local') {
    const pool = cloudSessions.filter((s) => s.agent === sourceFilter && inView(s));
    const shown = pool.filter((s) => !q
      || String(s.title || '').toLowerCase().includes(q)
      || String(s.model || '').toLowerCase().includes(q)
      || String(s.source || '').toLowerCase().includes(q));
    listEl.replaceChildren(...shown.map((s) => {
      const item = el('li', `chats__item${s.id === currentCloudId ? ' is-current' : ''}`);
      const when = el('div', 'chats__when');
      const countText = Number.isFinite(s.count) ? `${s.count} сообщ.` : '';
      when.append(el('span', '', `${s.updated ? day(s.updated) : ''} · ${sourceBadge(s)}`), el('span', 'chats__n', countText));
      const title = el('div', 'chats__title');
      title.append(marked(s.title || 'Новый разговор', q));
      item.append(when, title, chatActs(s.id, 'session', s.archived));
      item.tabIndex = 0;
      item.setAttribute('role', 'button');
      item.setAttribute('aria-pressed', String(s.id === currentCloudId));
      item.addEventListener('click', () => openCloudChat(s.id));
      item.addEventListener('keydown', (event) => {
        if (event.target !== item || !['Enter', ' '].includes(event.key)) return;
        event.preventDefault();
        openCloudChat(s.id);
      });
      return item;
    }));
    emptyEl.hidden = shown.length > 0;
    emptyEl.textContent = pool.length ? t.none : `Нет чатов ${CLOUD_SOURCE_LABELS[sourceFilter] || sourceFilter}.`;
    $('.hud__count').textContent = pool.length ? String(pool.length) : '';
    return;
  }
  const visibleLocal = chats.filter((chat) => (showNsfw || chat.mode !== 'nsfw') && inView(chat));
  const shown = visibleLocal.filter((chat) => matches(chat, q));
  listEl.replaceChildren(...shown.map((chat) => {
    const item = el('li', `chats__item${chat.id === current ? ' is-current' : ''}${chat.id === live ? ' is-live' : ''}`);
    const when = el('div', 'chats__when');
    when.append(el('span', '', `${day(chat.started)} · ${time(chat.started)}`), el('span', 'chats__n', t.messages(chat.count)));
    const title = el('div', 'chats__title');
    title.append(marked(chat.title, q));
    item.append(when, title, chatActs(chat.id, 'local', chat.archived));
    item.tabIndex = 0;
    item.setAttribute('role', 'button');
    item.setAttribute('aria-pressed', String(chat.id === current));
    item.addEventListener('click', () => show(chat.id));
    item.addEventListener('keydown', (event) => {
      if (event.target !== item || !['Enter', ' '].includes(event.key)) return;
      event.preventDefault();
      show(chat.id);
    });
    return item;
  }));
  emptyEl.hidden = shown.length > 0;
  emptyEl.textContent = visibleLocal.length ? t.none : t.empty;
  $('.hud__count').textContent = visibleLocal.length ? String(visibleLocal.length) : '';
}

async function loadCloudSessions() {
  if (typeof host?.agentsList !== 'function') return;
  const data = await host.agentsList().catch(() => null);
  if (Array.isArray(data?.sessions)) {
    cloudSessions = data.sessions;
    if (sourceFilter !== 'local') renderList();
  }
}

async function openCloudChat(id) {
  currentCloudId = id;
  cloudMessages = [];
  renderList();
  renderLog();
  const ticket = ++cloudHistoryTicket;
  const rows = await host.agentsHistory?.(id).catch(() => []);
  if (ticket !== cloudHistoryTicket || currentCloudId !== id) return;
  cloudMessages = Array.isArray(rows) ? rows : [];
  renderLog();
}

let hubSpeakRun = 0;
let hubSpeakAudio = null;
let hubSpeakBtn = null;

function stopHubSpeech() {
  hubSpeakRun++;
  try { hubSpeakAudio?.pause(); } catch {}
  hubSpeakAudio = null;
  if (hubSpeakBtn) {
    hubSpeakBtn.textContent = t.speak;
    hubSpeakBtn = null;
  }
}

async function speakHubText(text, btn) {
  if (hubSpeakBtn === btn) {
    stopHubSpeech();
    return;
  }
  stopHubSpeech();
  const clean = String(text || '').replace(PHOTO_MARK, '').replace(FILE_MARK, '').trim();
  const parts = speechParts(clean);
  if (!parts.length || typeof host.speak !== 'function') return;
  const run = ++hubSpeakRun;
  hubSpeakBtn = btn;
  btn.textContent = t.stop;
  let next = host.speak(parts[0]).catch(() => null);
  try {
    for (let i = 0; i < parts.length; i += 1) {
      const mp3 = await next;
      if (run !== hubSpeakRun) return;
      next = i + 1 < parts.length ? host.speak(parts[i + 1]).catch(() => null) : null;
      if (!mp3) continue;
      await new Promise((resolve) => {
        const url = URL.createObjectURL(new Blob([mp3], { type: 'audio/mpeg' }));
        const audio = new Audio(url);
        const done = () => {
          URL.revokeObjectURL(url);
          if (hubSpeakAudio === audio) hubSpeakAudio = null;
          resolve();
        };
        audio.onended = audio.onerror = audio.onpause = done;
        hubSpeakAudio = audio;
        audio.play().catch(done);
      });
      if (run !== hubSpeakRun) return;
    }
  } finally {
    if (run === hubSpeakRun) stopHubSpeech();
  }
}

function line(role, content, at, q, isolated = false, meta = null) {
  const item = el('li', `line ${role === 'user' ? 'is-you' : 'is-her'}`);
  const who = el('div', 'line__who');
  who.append(el('span', 'line__name', role === 'user' ? t.you : t.her), el('span', 'line__at', at ? time(at) : t.typing));
  if (at) {
    const copy = button(t.copy, 'line__copy', () => {
      host.chatsCopy(content);
      copy.textContent = t.copied;
      setTimeout(() => { copy.textContent = t.copy; }, 1200);
    });
    who.append(copy);
    if (role !== 'user' && String(content || '').replace(PHOTO_MARK, '').replace(FILE_MARK, '').trim()) {
      const speak = button(t.speak, 'line__speak', () => speakHubText(content, speak));
      who.append(speak);
    }
  }
  // a picture she sent ("скинь фото"): its mark becomes the picture under her words
  const photos = [...content.matchAll(PHOTO_MARK)].map((m) => m[1]);
  const contentWithoutPhotoMarks = content.replace(PHOTO_MARK, '');
  const metaArtifacts = Array.isArray(meta?.artifacts) ? meta.artifacts : [];
  const { segments, remainingArtifacts } = isolated
    ? { segments: [{ type: 'text', text: content }], remainingArtifacts: [] }
    : splitMediaSegments(contentWithoutPhotoMarks, metaArtifacts);
  const hasInlineMedia = !isolated && segments.some((s) => s.type === 'media');
  item.append(who);
  const thinkText = typeof meta?.thinking === 'string' ? meta.thinking.trim() : '';
  if (role === 'assistant' && thinkText) {
    const label = at ? `Размышления · ${thinkText.length} зн.` : `Размышляет… · ${thinkText.length} зн.`;
    const pill = button(label, 'line__think-pill', () => openThinkModal(thinkText, meta));
    item.append(pill);
  }
  if (role === 'assistant' && Array.isArray(meta?.toolSteps) && meta.toolSteps.length) {
    const strip = el('div', 'call-steps-strip');
    for (const st of meta.toolSteps) {
      const chip = el('span', `call-step-chip is-${st.state || 'done'}`);
      chip.textContent = st.target ? `${st.label} · ${String(st.target).slice(0, 40)}` : st.label;
      strip.append(chip);
    }
    item.append(strip);
  }
  if (isolated) {
    const text = el('p', 'line__text');
    text.append(marked(content, q));
    item.append(text);
  } else if (hasInlineMedia) {
    for (const seg of segments) {
      if (seg.type === 'text') {
        const text = el('p', 'line__text');
        appendHubText(text, seg.text, (part) => marked(part, q));
        item.append(text);
      } else if (seg.type === 'media' && seg.items.length) {
        renderArtifacts(item, seg.items, [], { host, compact: true });
      }
    }
  } else {
    const text = el('p', 'line__text');
    appendHubText(text, contentWithoutPhotoMarks.replace(FILE_MARK, '').trim(), (part) => marked(part, q));
    item.append(text);
  }
  for (const name of isolated ? [] : photos) {
    const clip = /\.(?:webm|mp4)$/i.test(name); // a clip she sent ("скинь видео"): looped, silent
    const wrap = el('div', 'artifact-card is-image');
    const img = el(clip ? 'video' : 'img', 'line__photo');
    img.src = `capri://gallery/${name}`;
    if (clip) Object.assign(img, { muted: true, loop: true, autoplay: true, playsInline: true });
    else img.alt = '';
    wrap.append(img);
    const actions = el('div', 'artifact-card__actions');
    if (typeof host?.gallerySave === 'function') actions.append(button('Сохранить', 'artifact-card__btn', () => host.gallerySave(name)));
    if (!clip && typeof host?.galleryCopy === 'function') {
      const copyPhoto = button('Копировать', 'artifact-card__btn', async () => {
        if (await host.galleryCopy(name)) {
          copyPhoto.textContent = t.copied;
          setTimeout(() => { copyPhoto.textContent = 'Копировать'; }, 1200);
        }
      });
      actions.append(copyPhoto);
    }
    if (typeof host?.galleryReveal === 'function') actions.append(button('В папке', 'artifact-card__btn', () => host.galleryReveal(name)));
    if (typeof host?.galleryDelete === 'function') {
      let timer = null;
      const delPhoto = button(t.del, 'artifact-card__btn', async () => {
        if (delPhoto.dataset.confirm !== '1') {
          delPhoto.dataset.confirm = '1';
          delPhoto.textContent = t.delSure;
          clearTimeout(timer);
          timer = setTimeout(() => { delPhoto.dataset.confirm = ''; delPhoto.textContent = t.del; }, 2500);
          return;
        }
        clearTimeout(timer);
        const res = await host.galleryDelete(name);
        if (res?.ok) wrap.remove();
      });
      actions.append(delPhoto);
    }
    if (actions.children.length) wrap.append(actions);
    item.append(wrap);
  }
  const byId = new Map();
  for (const art of (hasInlineMedia ? remainingArtifacts : metaArtifacts)) {
    if (art?.id) byId.set(art.id, art);
  }
  const artifacts = [...byId.values()];
  const links = Array.isArray(meta?.links) ? meta.links : [];
  if (artifacts.length || links.length) renderArtifacts(item, artifacts, links, { host });
  return item;
}

const PHOTO_MARK = /\[\[photo:(\d{8}-\d{6}-[0-9a-f]{4}\.(?:png|webm|mp4))\]\]/g;
const FILE_MARK = /\[\[file:([A-Za-z0-9_-]{4,80})\|([^\]\n|]{1,180})\]\]/g;

function renderLog({ keepScroll = false } = {}) {
  const q = query();
  const atBottom = linesEl.scrollHeight - linesEl.scrollTop - linesEl.clientHeight < 40;
  if (sourceFilter !== 'local' && currentCloudId) {
    const session = cloudSessions.find((s) => s.id === currentCloudId);
    const label = CLOUD_SOURCE_LABELS[session?.agent] || session?.agent || 'Облако';
    const parts = [label, session?.model, session ? sourceBadge(session) : ''].filter(Boolean);
    $('.log__when').replaceChildren(el('b', '', session?.title || 'Облачный диалог'), parts.length ? ` · ${parts.join(' · ')}` : '');
    $('.log__live').hidden = true;
    delBtn.hidden = true;
    $('.log__resume').hidden = true;
    if (exportBtn) exportBtn.hidden = !cloudMessages.length;
    const lines = cloudMessages.map((m) => line(m.role, m.content || m.text || '', m.at, q, false, m));
    const isEmpty = lines.length === 0;
    const logMain = linesEl.closest('.log');
    if (logMain) logMain.classList.toggle('is-empty', isEmpty);
    const welcomeEl = $('.log__welcome');
    if (welcomeEl) welcomeEl.hidden = true;
    linesEl.replaceChildren(...lines);
    if (q) linesEl.querySelector('mark')?.scrollIntoView({ block: 'center' });
    else if (!keepScroll || atBottom) linesEl.scrollTop = linesEl.scrollHeight;
    return;
  }
  const separate = usesTool();
  const chat = separate ? null : chats.find((c) => c.id === current);
  $('.log__when').replaceChildren(...(chat
    ? [el('b', '', day(chat.started)), ` · ${time(chat.started)} – ${time(chat.updated)} · ${t.messages(chat.count)}`]
    : [separate ? [modeLabel(), temporary ? t.temporary : ''].filter(Boolean).join(' · ') : t.newNote]));
  $('.log__live').hidden = !chat || chat.id !== live;
  delBtn.hidden = !chat;
  if (exportBtn) exportBtn.hidden = !chat || !(chat.messages?.length);
  sure = false;
  delBtn.textContent = t.del;
  delBtn.classList.remove('is-danger');
  // an old chat: your message would go elsewhere, so it asks to continue this one first
  $('.log__resume').hidden = !chat || chat.id === live;
  const turn = toolTurns.get(toolKey());
  const activeCallId = liveCall?.isActive?.() ? liveCall.getCallId?.() : null;
  const renderedTranscriptIds = new Set(callFeedItems.filter((x) => x.kind === 'transcript' && x.callId).map((x) => x.callId));
  const rawMessages = separate ? [turn?.question, turn?.answer].filter(Boolean) : chat?.messages || [];
  const messages = rawMessages.filter((m) => {
    if (!m?.callSummaryId) return true;
    if (activeCallId && m.callSummaryId === activeCallId) return false;
    if (renderedTranscriptIds.has(m.callSummaryId)) return false;
    return true;
  });
  const plainText = separate && !['research', 'search'].includes(chatMode);
  const lines = messages.map((m) => line(m.role, m.content, m.at, q, plainText, m));
  // her answer coming, under the live chat (or the new one)
  if (!separate && busy && (streamed || streamedThinking) && (current === live || (!current && !live))) {
    lines.push(line('assistant', streamed || '', null, '', false, streamedThinking ? { thinking: streamedThinking } : null));
  }
  // Live Call dividers, live harness step cards, and transcript cards stay visible across renderLog() refreshes
  if ((callFeedItems.length || callLiveSteps.size) && (liveCall?.isActive?.() || callFeedChatId === (current || ''))) {
    for (const node of buildCallFeedNodes()) lines.push(node);
  }
  const isEmpty = lines.length === 0;
  const logMain = linesEl.closest('.log');
  if (logMain) logMain.classList.toggle('is-empty', isEmpty);
  const welcomeEl = $('.log__welcome');
  if (welcomeEl) welcomeEl.hidden = separate || !isEmpty;
  linesEl.replaceChildren(...lines);
  attachActivity();
  if (q) linesEl.querySelector('mark')?.scrollIntoView({ block: 'center' });
  else if (!keepScroll || atBottom) linesEl.scrollTop = linesEl.scrollHeight;
}

function renderControls() {
  const separate = usesTool();
  const active = separate ? toolBusy : busy;
  const instantReady = active && isInstantSlashCommand(input.value);
  // Keep input enabled while active so instant slash commands (/status, /usage, /stop, ...) work immediately.
  input.disabled = false;
  input.placeholder = chatMode === 'research' ? t.researchPrompt : t.placeholder;
  sendBtn.textContent = (active && !instantReady) ? (readOnlyTool() ? t.checking : t.stop) : t.send;
  sendBtn.disabled = separate && !instantReady && (toolStopping || (readOnlyTool() && active));
  sendBtn.classList.toggle('is-danger', active && !instantReady && !readOnlyTool());
  $('.log__mic').disabled = separate;
  $('.log__ask').hidden = separate || !asking;
  for (const mode of modeItems) {
    const isNsfwMode = mode.dataset.chatMode === 'nsfw';
    mode.hidden = isNsfwMode && !showNsfw;
    const selected = mode.dataset.chatMode === chatMode;
    mode.classList.toggle('is-selected', selected);
    mode.setAttribute('aria-checked', String(selected));
    mode.disabled = toolBusy || (isNsfwMode && !showNsfw) || (temporary && mode.dataset.chatMode === 'research');
  }
  temporaryItem.disabled = toolBusy || connectedTool();
  imageItem.disabled = toolBusy || connectedTool();
  for (const item of connectedItems) item.disabled = toolBusy || temporary || chatMode === 'private';
  const totalAttached = attachedImages.length + attachedFiles.length;
  imageList.hidden = !totalAttached;
  imageList.disabled = toolBusy;
  imageList.textContent = [...attachedImages, ...attachedFiles].map(({ name }) => name).join(', ') + ' ×';
  imageList.title = lang === 'ru' ? 'Убрать вложения' : 'Remove attachments';
  temporaryItem.classList.toggle('is-selected', temporary);
  temporaryItem.setAttribute('aria-checked', String(temporary));
  $('[data-menu="chats-models"] .gem-model-btn__label').textContent =
    temporary && chatMode === 'capri' ? t.temporary : modeLabel();
  if (asking) {
    $('.log__ask-line').textContent = `${asking.line}?`;
    $('.log__ask-actions').replaceChildren(
      button(t.yes, 'is-primary', () => host.chatsAnswer('yes')),
      ...(asking.grantable ? [button(t.hour, '', () => host.chatsAnswer('hour'))] : []),
      button(t.no, '', () => host.chatsAnswer('no')),
    );
  }
}

function hint(text) {
  hintEl.hidden = !text;
  hintEl.textContent = text || '';
}

function show(id) {
  if (toolBusy) return;
  setChatMode('capri', false);
  current = id;
  following = id === live;
  renderList();
  renderLog();
  input.focus();
}

async function load() {
  const res = await host.chatsList().catch(() => ({ chats: [], current: null }));
  chats = res.chats;
  const was = live;
  live = res.current;
  // following the live chat (or a new one that just began): stay on it
  if (following || (current === null && was === null)) current = live;
  if (current && !chats.some((c) => c.id === current)) {
    current = live;
    following = true;
  }
  renderList();
  renderLog({ keepScroll: true });
}

function setChatMode(mode, nextTemporary) {
  if (toolBusy || (['research', 'search', 'pim'].includes(mode) && nextTemporary) ||
      (mode === chatMode && nextTemporary === temporary)) return;
  if (usesTool() && chatMode !== 'research') toolTurns.delete(toolKey());
  else drafts.set(toolKey(), input.value);
  attachedImages = [];
  attachedFiles = [];
  imageSelection++;
  chatMode = mode;
  temporary = nextTemporary;
  input.value = drafts.get(toolKey()) || '';
  hint(null);
  slashMenu?.refresh();
  quickSkills?.sync();
  renderControls();
  renderLog();
  input.focus();
}

for (const mode of modeItems) {
  mode.addEventListener('click', () => setChatMode(mode.dataset.chatMode, temporary));
}
temporaryItem.addEventListener('click', () => setChatMode(chatMode, !temporary));
for (const item of connectedItems) item.addEventListener('click', () => setChatMode(item.dataset.plusAction, false));
function readFileAsBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const s = String(reader.result || '');
      const comma = s.indexOf(',');
      resolve(comma >= 0 ? s.slice(comma + 1) : '');
    };
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

async function applyPreloadedAttachments(encodedItems) {
  if (!encodedItems?.length || toolBusy || connectedTool()) return;
  const typedText = input.value;
  if (chatMode === 'capri' && !temporary) {
    setChatMode('capri', true);
    if (typedText && !input.value) input.value = typedText;
  }
  const nextImages = [...attachedImages];
  const nextFiles = [...attachedFiles];
  for (const item of encodedItems) {
    if (!item?.data || !item?.name) continue;
    const isImg = item.isImage || /^image\/(?:png|jpeg|webp)$/i.test(item.mime || '');
    if (isImg) {
      if (nextImages.length >= 4) continue;
      nextImages.push({ name: item.name, data: item.data });
    } else {
      if (nextFiles.length >= 4) continue;
      nextFiles.push({ name: item.name, mime: item.mime || 'application/octet-stream', data: item.data });
    }
  }
  attachedImages = nextImages;
  attachedFiles = nextFiles;
  hint(null);
  renderControls();
  input.focus();
}

async function attachBrowserAttachments(rawFiles) {
  const list = Array.from(rawFiles || []).filter(Boolean);
  if (!list.length || toolBusy || connectedTool()) return;
  const imgMimes = new Set(['image/png', 'image/jpeg', 'image/webp']);
  const imgs = list.filter((f) => imgMimes.has(f.type));
  const docs = list.filter((f) => !imgMimes.has(f.type));
  if (attachedImages.length + imgs.length > 4 || imgs.some((f) => f.size > 4 * 1024 * 1024)) {
    hint(lang === 'ru' ? 'Можно до 4 изображений PNG/JPEG/WebP, каждое до 4 МБ.' : 'Up to 4 PNG/JPEG/WebP images, max 4 MB each.');
    return;
  }
  if (attachedFiles.length + docs.length > 4 || docs.some((f) => f.size > 10 * 1024 * 1024)) {
    hint(lang === 'ru' ? 'Можно до 4 файлов, каждый до 10 МБ.' : 'Up to 4 files, max 10 MB each.');
    return;
  }
  const typedText = input.value;
  if (chatMode === 'capri' && !temporary) {
    setChatMode('capri', true);
    if (typedText && !input.value) input.value = typedText;
  }
  const selection = ++imageSelection;
  try {
    const encoded = await Promise.all(list.map(async (file, idx) => {
      const isImage = imgMimes.has(file.type);
      const ext = file.type === 'image/png' ? '.png' : file.type === 'image/jpeg' ? '.jpg' : file.type === 'image/webp' ? '.webp' : '';
      const name = (file.name && file.name !== 'image.png') ? file.name : `clipboard-${Date.now()}-${idx + 1}${ext || '.bin'}`;
      return { name, mime: file.type || 'application/octet-stream', data: await readFileAsBase64(file), isImage };
    }));
    if (selection !== imageSelection || toolBusy) return;
    await applyPreloadedAttachments(encoded);
  } catch {
    if (selection === imageSelection) hint(lang === 'ru' ? 'Не удалось прочитать вложение.' : 'Could not read attachment.');
  }
}

imageItem.addEventListener('click', () => imageInput.click());
imageInput.addEventListener('change', async () => {
  const files = Array.from(imageInput.files);
  imageInput.value = '';
  await attachBrowserAttachments(files);
});
imageList.addEventListener('click', () => {
  attachedImages = [];
  attachedFiles = [];
  imageSelection++;
  renderControls();
});

input.addEventListener('paste', async (e) => {
  const clipFiles = [];
  for (const f of Array.from(e.clipboardData?.files || [])) clipFiles.push(f);
  if (!clipFiles.length && e.clipboardData?.items) {
    for (const item of Array.from(e.clipboardData.items)) {
      if (item.kind === 'file') {
        const f = item.getAsFile();
        if (f) clipFiles.push(f);
      }
    }
  }
  if (clipFiles.length) {
    e.preventDefault();
    await attachBrowserAttachments(clipFiles);
    return;
  }
  const plainText = e.clipboardData?.getData('text/plain') || '';
  if (!plainText && typeof host?.readClipboardFiles === 'function') {
    const nativeFiles = await host.readClipboardFiles().catch(() => []);
    if (nativeFiles?.length) {
      e.preventDefault();
      await applyPreloadedAttachments(nativeFiles);
    }
  }
});

const chatLogPane = $('.log');
if (chatLogPane) {
  chatLogPane.addEventListener('dragover', (e) => {
    if (e.dataTransfer?.types?.includes('Files')) e.preventDefault();
  });
  chatLogPane.addEventListener('drop', async (e) => {
    const dropped = Array.from(e.dataTransfer?.files || []);
    if (dropped.length) {
      e.preventDefault();
      await attachBrowserAttachments(dropped);
    }
  });
}

async function sendPlainMessage(text) {
  if (usesTool()) {
    const research = chatMode === 'research';
    const images = attachedImages.map(({ data }) => data);
    const files = attachedFiles.map(({ name, mime, data }) => ({ name, mime, data }));
    const content = [text, [...attachedImages, ...attachedFiles].map(({ name }) => name).join(', ')].filter(Boolean).join('\n');
    attachedImages = [];
    attachedFiles = [];
    imageSelection++;
    const turn = { question: { role: 'user', content, at: Date.now() } };
    toolTurns.set(toolKey(), turn);
    toolBusy = true;
    hint(research ? t.researching : readOnlyTool() ? t.checking : t.localWorking);
    renderControls();
    renderLog();
    try {
      const result = await host.chatsRunTool({ text, mode: chatMode, ephemeral: temporary, images, files });
      if (result.stopped) hint(research ? t.stopped : t.localStopped);
      else {
        turn.answer = {
          role: 'assistant',
          content: result.reply,
          ...(typeof result.thinking === 'string' && result.thinking.trim() && { thinking: result.thinking.trim() }),
          ...(Array.isArray(result.artifacts) && { artifacts: result.artifacts }),
          ...(Array.isArray(result.links) && { links: result.links }),
          at: Date.now(),
        };
        hint(null);
      }
    } catch (err) {
      hint(err.message);
    } finally {
      toolBusy = false;
      toolStopping = false;
      renderControls();
      renderLog();
      input.focus();
    }
    return;
  }
  hint(null);
  current = live;
  following = true;
  streamed = '';
  streamedThinking = '';
  host.chatsSend(text);
}

function triggerStopActive() {
  if (usesTool()) {
    if (toolBusy && !toolStopping && !readOnlyTool()) {
      toolStopping = true;
      hint(chatMode === 'research' ? t.stopping : t.localStopping);
      renderControls();
      host.chatsStopTool();
    }
    return;
  }
  if (busy) host.chatsStop();
}

function triggerNewChat() {
  if (toolBusy) return;
  if (sourceFilter !== 'local') {
    sourceFilter = 'local';
    currentCloudId = null;
    cloudMessages = [];
  }
  if (usesTool() && chatMode !== 'research') {
    toolTurns.delete(toolKey());
    attachedImages = [];
    attachedFiles = [];
    imageSelection++;
    input.value = '';
    contextPct = 0;
    hint(null);
    renderControls();
    renderLog();
    input.focus();
    return;
  }
  setChatMode('capri', false);
  current = null;
  following = true;
  contextPct = 0;
  host.chatsNew();
  renderList();
  renderLog();
  input.focus();
}

async function runCompactFlow(focus = '', preCompacted = null) {
  let res = preCompacted;
  if (!res && typeof host.chatCompact === 'function') {
    hint('Сжимаю контекст…');
    try {
      res = await host.chatCompact({
        mode: chatMode,
        ephemeral: temporary,
        history: currentHistory(),
        focus,
      });
    } catch (err) {
      hint(err.message || 'Не удалось сжать контекст.');
      return;
    }
  }
  if (!res || res.error) {
    hint(res?.error || 'Сжатие контекста недоступно.');
    return;
  }
  const pct = extractContextPct(res.context);
  if (pct !== null) contextPct = pct;
  if (usesTool() && Array.isArray(res.history)) {
    const lastTurn = res.history[res.history.length - 1];
    toolTurns.set(toolKey(), {
      answer: { role: 'assistant', content: res.summary || lastTurn?.content || 'Контекст сжат.', at: Date.now() },
    });
    renderLog();
  } else {
    await load();
  }
  const stats = Number.isFinite(res.droppedCount)
    ? `Сжато сообщений: ${res.droppedCount}, оставлено: ${res.keptCount ?? ''}`.trim()
    : 'Контекст обновлён';
  hint(null);
  showSlashCard(slashDock, {
    title: '/compact',
    meta: pct !== null ? `${stats} · ${pct}%` : stats,
    icon: 'compact',
    text: res.summary || 'Ранняя часть разговора свёрнута в конспект.',
    formatBody: (node, txt) => appendHubText(node, txt),
  });
  slashMenu?.refresh();
}

async function runBtwSideQuestion(questionText, preReply = '') {
  if (preReply) {
    showSlashCard(slashDock, {
      title: '/btw',
      meta: 'В стороне · без записи в историю',
      icon: 'message',
      text: preReply,
      formatBody: (node, txt) => appendHubText(node, txt),
    });
    return;
  }
  if (!questionText) return;
  showSlashCard(slashDock, {
    title: '/btw',
    meta: 'Отвечаю без записи в историю…',
    icon: 'message',
    text: 'Запрашиваю ответ…',
  });
  try {
    const res = await host.chatsRunTool({ text: questionText, mode: chatMode, ephemeral: true });
    showSlashCard(slashDock, {
      title: '/btw',
      meta: 'В стороне · без записи в историю',
      icon: 'message',
      text: res?.reply || 'Нет ответа.',
      formatBody: (node, txt) => appendHubText(node, txt),
    });
  } catch (err) {
    showSlashCard(slashDock, {
      title: '/btw',
      meta: 'Ошибка',
      icon: 'message',
      text: err.message || 'Не удалось получить ответ.',
    });
  }
}

async function executeSlashCommand(rawText, { confirm = false } = {}) {
  const parsed = parseLeadingSlash(rawText);
  if (!parsed) return false;
  const cmdName = parsed.cmd;
  const isInstant = isInstantSlashCommand(rawText);

  if (typeof host.commandsRun !== 'function') {
    // Graceful local fallback if backend IPC isn't ready yet
    if (cmdName === 'stop') { triggerStopActive(); return true; }
    if (cmdName === 'new' || cmdName === 'clear') { triggerNewChat(); return true; }
    if (cmdName === 'focus') { applySlashState({ focus: !slashState.focus }); return true; }
    if (cmdName === 'copy') {
      const reply = lastAssistantReply();
      if (reply) { host.chatsCopy(reply); hint(t.copied); }
      return true;
    }
    if (cmdName === 'retry') {
      const prev = lastUserMessage();
      if (prev && !busy && !toolBusy) await sendPlainMessage(prev);
      return true;
    }
    if (cmdName === 'help' || cmdName === 'skills' || cmdName === 'plugins' || cmdName === 'plugin' || cmdName === 'hookify' || cmdName === 'connectors' || cmdName === 'connector' || cmdName === 'docker' || cmdName === 'tools' || cmdName === 'pc' || cmdName === 'инструменты' || cmdName === 'phone' || cmdName === 'телефон' || cmdName === 'xiaomi') {
      const targetTab = cmdName === 'skills'
        ? 'skills'
        : (['plugins', 'plugin', 'hookify'].includes(cmdName)
          ? 'plugins'
          : (['connectors', 'connector'].includes(cmdName)
            ? 'connectors'
            : (cmdName === 'docker'
              ? 'docker'
              : (['tools', 'pc', 'инструменты'].includes(cmdName)
                ? 'tools'
                : (['phone', 'телефон', 'xiaomi'].includes(cmdName) ? 'phone' : 'commands')))));
      openActiveCatalog(targetTab, cmdName === 'hookify' ? { focusPluginId: 'hookify' } : {});
      return true;
    }
    return false;
  }

  let result;
  try {
    result = await host.commandsRun({
      text: rawText,
      mode: chatMode,
      ephemeral: temporary,
      sessionId: current || live || null,
      history: currentHistory(),
      confirm,
    });
  } catch (err) {
    hint(err.message || 'Не удалось выполнить команду.');
    return true;
  }

  if (!result) return false;
  if (result.error) {
    hint(result.error);
    return true;
  }

  if (result.state) applySlashState(result.state);
  const nextPct = extractContextPct(result.context);
  if (nextPct !== null) contextPct = nextPct;

  if (result.confirmRequired) {
    showSlashConfirm(slashDock, {
      text: result.reply || 'Удалить текущий разговор навсегда?',
      confirmLabel: 'Удалить',
      cancelLabel: 'Отмена',
      onConfirm: () => { executeSlashCommand(rawText, { confirm: true }); },
      onCancel: () => { hint('Удаление отменено.'); },
    });
    return true;
  }

  const act = normalizeSlashAction(result.action);
  const actType = act?.type || '';

  // /learn and /навык-файлы change the skills on disk: the slash menu re-reads them, the reply still shows.
  if (actType === 'skills-changed') window.dispatchEvent(new CustomEvent('capri:skills-changed', { detail: null }));

  if (actType === 'open-styles') {
    openStylesLibrary();
    return true;
  }

  if (actType === 'open-catalog') {
    openCatalogModal({
      initialTab: act.tab || result.tab || 'commands',
      focusPluginId: act.focusPlugin || act.pluginId || act.focusPluginId || result.focusPlugin || result.pluginId || null,
      focusConnectorId: act.focusConnector || act.connectorId || act.focusConnectorId || result.focusConnector || result.connectorId || null,
      getContext: getChatsSlashContext,
      onRunCommand: handleCatalogSelect,
      onSkillsChanged: handleChatsSkillsChanged,
      onPluginsChanged: handleChatsPluginsChanged,
      onConnectorsChanged: handleChatsConnectorsChanged,
    });
    return true;
  }

  if (cmdName === 'docker' && !result.handled) {
    openActiveCatalog('docker');
    return true;
  }

  if ((cmdName === 'tools' || cmdName === 'pc' || cmdName === 'инструменты') && !result.handled) {
    openActiveCatalog('tools');
    return true;
  }

  if ((cmdName === 'phone' || cmdName === 'телефон' || cmdName === 'xiaomi') && !result.handled) {
    openActiveCatalog('phone');
    return true;
  }

  if (actType === 'stop') {
    triggerStopActive();
    if (result.reply) hint(result.reply);
    return true;
  }

  if (actType === 'new' || actType === 'clear') {
    triggerNewChat();
    if (result.reply) hint(result.reply);
    return true;
  }

  if (actType === 'retry') {
    const prev = act.text || lastUserMessage();
    if (!prev) {
      hint('Нет сообщения для повтора.');
      return true;
    }
    if (!busy && !toolBusy) await sendPlainMessage(prev);
    return true;
  }

  if (actType === 'copy') {
    const toCopy = act.text || lastAssistantReply() || result.reply || '';
    if (toCopy) {
      host.chatsCopy(toCopy);
      hint(result.reply || t.copied);
    } else {
      hint('Нечего копировать.');
    }
    return true;
  }

  if (actType === 'compact' || result.compacted) {
    await runCompactFlow(act?.focus || parsed.rest, result.compacted || null);
    return true;
  }

  if (actType === 'focus') {
    const nextFocus = typeof act.value === 'boolean' ? act.value : (typeof result.state?.focus === 'boolean' ? result.state.focus : !slashState.focus);
    applySlashState({ focus: nextFocus });
    if (result.reply) hint(result.reply);
    return true;
  }

  if (['plan-mode', 'effort', 'temp', 'output-style', 'advisor', 'autocompact', 'pet'].includes(actType)) {
    if (result.reply) hint(result.reply);
    slashMenu?.refresh();
    return true;
  }

  if (actType === 'model') {
    if (act.mode && ['capri', 'task', 'private', 'nsfw', 'research'].includes(act.mode)) {
      setChatMode(act.mode, temporary && act.mode !== 'research');
    }
    if (result.reply) hint(result.reply);
    slashMenu?.refresh();
    return true;
  }

  if (['rename', 'pin', 'archive'].includes(actType)) {
    await load();
    if (result.reply) hint(result.reply);
    return true;
  }

  if (actType === 'delete') {
    const targetId = act.id || current;
    if (targetId && !act.deleted) host.chatsDelete(targetId);
    current = null;
    following = true;
    await load();
    if (result.reply) hint(result.reply);
    return true;
  }

  if (actType === 'fork') {
    await load();
    const forkedId = act.sessionId || act.id;
    if (forkedId) show(forkedId);
    if (result.reply) hint(result.reply);
    return true;
  }

  if (actType === 'btw' || cmdName === 'btw') {
    const rewrite = typeof result.promptRewrite === 'string'
      ? result.promptRewrite
      : (result.promptRewrite?.text || result.promptRewrite?.prompt || parsed.rest);
    await runBtwSideQuestion(rewrite, result.reply || '');
    return true;
  }

  if (result.promptRewrite) {
    const rewriteText = typeof result.promptRewrite === 'string'
      ? result.promptRewrite
      : (result.promptRewrite.text || result.promptRewrite.prompt || '');
    const targetMode = result.promptRewrite.mode || act?.mode;
    if (targetMode && ['capri', 'task', 'private', 'nsfw', 'research', 'search', 'pim'].includes(targetMode)) {
      if (!(temporary && ['research', 'search', 'pim'].includes(targetMode))) {
        setChatMode(targetMode, temporary);
      }
    }
    if (rewriteText) {
      const active = usesTool() ? toolBusy : busy;
      if (active) {
        hint(t.busy);
        return true;
      }
      await sendPlainMessage(rewriteText);
      return true;
    }
  }

  if (result.handled) {
    if (result.reply) {
      if (isInstant || result.instant || result.reply.includes('\n') || result.reply.length > 100) {
        showSlashCard(slashDock, {
          title: `/${cmdName}`,
          meta: nextPct !== null ? `Контекст: ${nextPct}%` : '',
          icon: cmdName,
          text: result.reply,
          formatBody: (node, txt) => appendHubText(node, txt),
        });
        hint(null);
      } else {
        hint(result.reply);
      }
    }
    if (cmdName === 'reload-skills') {
      slashMenu?.refresh();
      quickSkills?.sync();
    }
    return true;
  }

  return false;
}

function getChatsSlashContext() {
  return {
    mode: chatMode,
    ephemeral: temporary,
    agent: null,
    pct: estimateContextPct(),
  };
}

function handleCatalogSelect(it) {
  if (it?.kind === 'plugin') {
    openCatalogModal({
      initialTab: 'plugins',
      focusPluginId: it.id || it.name || null,
      getContext: getChatsSlashContext,
      onRunCommand: handleCatalogSelect,
      onSkillsChanged: handleChatsSkillsChanged,
      onPluginsChanged: handleChatsPluginsChanged,
      onConnectorsChanged: handleChatsConnectorsChanged,
    });
    return;
  }
  if (it?.kind === 'connector') {
    const mention = it.mention || `@${it.id || it.name}`;
    const prev = input.value.trim();
    input.value = prev ? `${prev} ${mention} ` : `${mention} `;
    input.focus();
    renderControls();
    return;
  }
  const slash = it.slash || `/${it.name}`;
  const needsArgs = it.kind === 'skill' || it.kind === 'prompt' || (it.argsHint && String(it.argsHint).trim().startsWith('<'));
  if (needsArgs) {
    const prev = input.value.trim();
    input.value = prev ? `${slash} ${prev}` : `${slash} `;
    input.focus();
    renderControls();
    return;
  }
  input.value = '';
  renderControls();
  executeSlashCommand(slash);
}

function handleChatsSkillsChanged(data) {
  if (data) quickSkills?.applyData(data);
  else quickSkills?.sync();
  slashMenu?.refresh();
}

function handleChatsPluginsChanged() {
  quickSkills?.sync();
  slashMenu?.refresh();
}

function handleChatsConnectorsChanged() {
  slashMenu?.refresh();
}

slashMenu = attachSlashMenu({
  input,
  container: composeEl,
  getContext: getChatsSlashContext,
  onSelectItem: (it, { runImmediately }) => {
    renderControls();
    if (runImmediately) {
      const text = input.value.trim() || it.slash || `/${it.name}`;
      input.value = '';
      renderControls();
      executeSlashCommand(text);
    }
  },
  onOpenCatalog: (tabId, opts) => {
    openCatalogModal({
      initialTab: tabId,
      focusPluginId: opts?.focusPluginId || null,
      focusConnectorId: opts?.focusConnectorId || null,
      getContext: getChatsSlashContext,
      onRunCommand: handleCatalogSelect,
      onSkillsChanged: handleChatsSkillsChanged,
      onPluginsChanged: handleChatsPluginsChanged,
      onConnectorsChanged: handleChatsConnectorsChanged,
    });
  },
});

registerCatalogTarget('chats', {
  getContext: getChatsSlashContext,
  onRunCommand: handleCatalogSelect,
  onSkillsChanged: handleChatsSkillsChanged,
  onPluginsChanged: handleChatsPluginsChanged,
  onConnectorsChanged: handleChatsConnectorsChanged,
});

quickSkills = bindQuickSkillToggles({
  root: $('[data-popover="chats-plus"]'),
  triggerBtn: $('[data-menu="chats-plus"]'),
  getContext: getChatsSlashContext,
  onChanged: () => {
    slashMenu?.refresh();
  },
});

const catalogBtn = document.querySelector('.hud__catalog-btn');
if (catalogBtn) {
  catalogBtn.addEventListener('click', () => openActiveCatalog('commands'));
}

input.addEventListener('input', () => {
  if (busy || toolBusy) renderControls();
});

composeEl.addEventListener('submit', async (e) => {
  e.preventDefault();
  const text = input.value.trim();
  const separate = usesTool();
  const active = separate ? toolBusy : busy;

  // CRITICAL: Instant slash commands execute IMMEDIATELY even while busy or toolBusy!
  if (text && isInstantSlashCommand(text)) {
    input.value = '';
    slashMenu?.close();
    renderControls();
    await executeSlashCommand(text);
    return;
  }

  // If a Live Call is active in this chat, typing routes directly into the call turn (text + voice in one flow)
  if (liveCall?.isActive?.()) {
    if (!text && !attachedImages.length) return;
    input.value = '';
    const imgs = attachedImages.map((im) => ({ dataBase64: im.data, mime: im.mime }));
    attachedImages = [];
    renderControls();
    await liveCall.sendTurn(text, imgs);
    return;
  }

  if (active) {
    if (!text) {
      triggerStopActive();
      return;
    }
    hint(t.busy);
    return;
  }

  if (text.startsWith('/')) {
    input.value = '';
    slashMenu?.close();
    renderControls();
    const handled = await executeSlashCommand(text);
    if (handled) return;
    // Unrecognized slash text falls through as normal message
  }

  if (separate) {
    if (!text && !attachedImages.length) return;
    input.value = '';
    await sendPlainMessage(text);
    return;
  }
  if (!text) return;
  input.value = '';
  await sendPlainMessage(text);
});
$('.log__mic').addEventListener('click', () => host.chatsListen());
$('.log__resume-go').addEventListener('click', () => {
  if (!current) return;
  following = true;
  host.chatsResume(current);
});
$('.hud__new').addEventListener('click', triggerNewChat);
delBtn.addEventListener('click', () => {
  if (!current) return;
  if (!sure) {
    sure = true;
    delBtn.textContent = t.delSure;
    delBtn.classList.add('is-danger');
    return;
  }
  host.chatsDelete(current);
  current = null;
  following = true;
});
addEventListener('keydown', (e) => {
  if (e.key === 'Escape') host.closeChats();
});
search.addEventListener('input', () => {
  renderList();
  renderLog();
});

// one reload for a burst of changes (emptying the bin sends one per chat)
let changedTimer = null;
host.onChatsChanged(() => {
  clearTimeout(changedTimer);
  changedTimer = setTimeout(() => {
    load();
    loadCloudSessions();
    loadTrash();
  }, 150);
});
for (const btn of viewButtons) {
  btn.addEventListener('click', () => {
    chatView = btn.dataset.chatView || 'active';
    renderList();
    if (chatView === 'trash') loadTrash();
  });
}
host.onChatsDelta((piece) => {
  streamed += piece;
  if (current === live || current === null) renderLog({ keepScroll: true });
});
if (typeof host?.onChatsThinking === 'function') {
  host.onChatsThinking((piece) => {
    streamedThinking += piece;
    if (current === live || current === null) renderLog({ keepScroll: true });
  });
}
host.onChatsState((state) => {
  const was = busy;
  busy = Boolean(state?.busy);
  asking = state?.asking || null;
  if (!usesTool() && state?.refused) hint(state.refused === 'busy' ? t.busy : t.closed);
  if (was && !busy) {
    streamed = '';
    streamedThinking = '';
  }
  renderControls();
  renderLog({ keepScroll: true });
});

for (const btn of sourceButtons) {
  btn.addEventListener('click', () => {
    const next = btn.dataset.chatSource || 'local';
    if (next === sourceFilter) return;
    sourceFilter = next;
    if (next === 'local') {
      currentCloudId = null;
      cloudMessages = [];
      renderList();
      renderLog();
      return;
    }
    const matching = cloudSessions.filter((s) => s.agent === next);
    if (matching.length && !matching.some((s) => s.id === currentCloudId)) {
      openCloudChat(matching[0].id);
    } else {
      currentCloudId = matching[0]?.id || null;
      cloudMessages = [];
      renderList();
      renderLog();
    }
    loadCloudSessions();
  });
}
if (exportBtn) {
  exportBtn.addEventListener('click', async () => {
    const targetId = sourceFilter !== 'local' ? currentCloudId : current;
    if (!targetId || typeof host?.agentsExportSession !== 'function') return;
    try {
      const res = await host.agentsExportSession({ id: targetId, format: 'md', target: 'save' });
      if (res?.message) hint(res.message);
    } catch (err) {
      hint(err.message || 'Не удалось экспортировать.');
    }
  });
}
if (typeof host?.onAgentsUpdate === 'function') {
  host.onAgentsUpdate(({ delta }) => {
    if (typeof delta !== 'string') loadCloudSessions();
  });
}

function applyShowNsfw(cfg) {
  showNsfw = Boolean(cfg?.showNsfw === true);
  if (!showNsfw && chatMode === 'nsfw') {
    setChatMode('capri', temporary);
  } else {
    renderControls();
  }
  renderList();
}
if (typeof host?.getConfig === 'function') host.getConfig().then(applyShowNsfw).catch(() => {});
if (typeof host?.onConfig === 'function') host.onConfig(applyShowNsfw);

const thinkBackdropEl = $('.gem-think-backdrop');
const thinkBodyEl = $('.gem-think-modal__body');
const thinkMetaEl = $('.gem-think-modal__meta');
const thinkCloseEl = $('.gem-think-modal__close');

function closeThinkModal() {
  if (thinkBackdropEl) thinkBackdropEl.hidden = true;
}

function openThinkModal(text, meta = null) {
  if (!thinkBackdropEl || !thinkBodyEl) return;
  thinkBodyEl.textContent = text || '';
  const parts = [];
  if (meta?.model) parts.push(meta.model);
  if (meta?.effort) parts.push(`Усилие: ${meta.effort}`);
  parts.push(`${String(text || '').length} зн.`);
  if (thinkMetaEl) thinkMetaEl.textContent = parts.join(' · ');
  thinkBackdropEl.hidden = false;
}

thinkCloseEl?.addEventListener('click', closeThinkModal);
thinkBackdropEl?.addEventListener('click', (e) => {
  if (e.target === thinkBackdropEl) closeThinkModal();
});
addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && thinkBackdropEl && !thinkBackdropEl.hidden) {
    e.stopImmediatePropagation();
    closeThinkModal();
  }
}, true);

const localModelBtn = $('[data-menu="local-models"]');
const localModelPop = $('[data-popover="local-models"]');

function iconNode(key, fallback = '◆') {
  const span = el('span', 'gem-popover__icon');
  span.setAttribute('aria-hidden', 'true');
  const svg = brandSvg(key);
  if (svg) span.innerHTML = svg;
  else span.textContent = fallback;
  return span;
}

function closeLocalPopover() {
  if (localModelPop) localModelPop.hidden = true;
  if (localModelBtn) localModelBtn.setAttribute('aria-expanded', 'false');
}

function renderLocalButton(cat) {
  if (!localModelBtn || !cat) return;
  const brandSpan = localModelBtn.querySelector('.gem-model-btn__brand');
  const labelSpan = localModelBtn.querySelector('.gem-model-btn__label');
  const selectedId = cat.selectedId || 'auto';
  const active = cat.models?.find((m) => m.id === selectedId);
  if (brandSpan) {
    const svg = active ? brandSvg(active.icon) : '';
    brandSpan.innerHTML = svg || '';
  }
  if (labelSpan) {
    if (!active || selectedId === 'auto') {
      labelSpan.textContent = 'Авто';
    } else {
      const effortId = cat.efforts?.[active.id] ?? active.defaultEffort;
      const effSpec = active.efforts?.find((e) => e.id === effortId);
      const suffix = active.thinkingMode !== 'none' && effSpec && !['false', 'none'].includes(effSpec.id)
        ? ` · ${effSpec.shortLabel || effSpec.label}`
        : '';
      labelSpan.textContent = `${active.title.replace(' (MoE) A4B', '').replace(' (26.1B)', '')}${suffix}`;
    }
  }
}

// ⚡ «Флеш» in Inkling's box: Inkling answers alone (no Qwen, no cloud); 🧠 «Мозг» in Qwen's box: Qwen takes every
// task but chat, with the T=3 loop. One at a time; lit yellow when on; the same button again turns it off.
const THINK_MODE_BUTTONS = {
  inkling: { mode: 'flash', glyph: '⚡', title: 'Флеш: отвечает только Inkling, без Qwen и облака — быстрее' },
  qwen: { mode: 'brain', glyph: '🧠', title: 'Мозг: задачи идут к Qwen с петлёй T=3 — дольше, но качественнее' },
};
function thinkModeButton(modelItem) {
  const spec = THINK_MODE_BUTTONS[modelItem?.family];
  if (!spec || typeof host?.chatsSetThinkMode !== 'function') return null;
  const on = localCatalog?.thinkMode === spec.mode;
  const btn = el('button', `gem-think-mode${on ? ' is-on' : ''}`, spec.glyph);
  btn.type = 'button';
  btn.title = spec.title;
  btn.setAttribute('aria-label', spec.title);
  btn.setAttribute('aria-pressed', String(on));
  btn.addEventListener('click', async (e) => {
    e.stopPropagation();
    const next = await host.chatsSetThinkMode(spec.mode).catch(() => null);
    if (next?.ok) applyLocalCatalog(next);
  });
  return btn;
}

function buildEffortBox(modelItem, currentEffort) {
  if (!modelItem || modelItem.thinkingMode === 'none' || !Array.isArray(modelItem.efforts) || !modelItem.efforts.length) return null;
  const box = el('div', 'gem-effort-box');
  const curIdx = Math.max(0, modelItem.efforts.findIndex((e) => e.id === currentEffort));
  const activeSpec = modelItem.efforts[curIdx] || modelItem.efforts[0];
  const head = el('div', 'gem-effort-box__head');
  head.append(el('span', '', 'Размышления'), el('span', 'gem-effort-box__sub', activeSpec.label));
  const modeBtn = thinkModeButton(modelItem);
  if (modeBtn) head.append(modeBtn);
  const track = el('div', 'gem-effort-track');
  modelItem.efforts.forEach((eff, idx) => {
    const dot = el('button', `gem-effort-dot${idx < curIdx ? ' is-filled' : ''}${idx === curIdx ? ' is-active' : ''}`);
    dot.type = 'button';
    dot.title = eff.label;
    dot.setAttribute('aria-label', eff.label);
    dot.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (typeof host?.chatsSetLocalEffort !== 'function') return;
      const next = await host.chatsSetLocalEffort(modelItem.id, eff.id).catch(() => null);
      if (next?.ok) applyLocalCatalog(next);
    });
    track.append(dot);
  });
  const labels = el('div', 'gem-effort-labels');
  labels.append(
    el('span', '', modelItem.efforts[0].shortLabel || modelItem.efforts[0].label),
    el('span', '', modelItem.efforts.at(-1).shortLabel || modelItem.efforts.at(-1).label),
  );
  box.append(head, track, labels);
  return box;
}

function renderLocalPopover() {
  if (!localModelPop || !localCatalog) return;
  const nodes = [];
  const selectedId = localCatalog.selectedId || 'auto';
  const activeModel = localCatalog.models?.find((m) => m.id === selectedId);
  const families = Array.isArray(localCatalog.families) ? localCatalog.families : [];

  if (localMenuFamily) {
    const fam = families.find((f) => f.id === localMenuFamily);
    if (!fam) {
      localMenuFamily = null;
    } else {
      const backBtn = button(`← ${fam.label}`, 'gem-popover__back', (e) => {
        e.stopPropagation();
        localMenuFamily = null;
        renderLocalPopover();
      });
      nodes.push(backBtn, el('div', 'gem-popover__divider'));
      for (const m of fam.models) {
        const isSelected = m.id === selectedId && m.selectable;
        const row = el('button', `gem-popover__item${isSelected ? ' is-selected' : ''}${m.selectable ? '' : ' is-disabled'}`);
        row.type = 'button';
        row.setAttribute('role', 'menuitemradio');
        row.setAttribute('aria-checked', String(isSelected));
        if (!m.selectable) row.disabled = true;
        const body = el('span', 'gem-popover__body');
        body.append(el('strong', '', m.title), el('small', '', m.subtitle));
        const check = el('span', 'gem-popover__check', '✓');
        check.setAttribute('aria-hidden', 'true');
        row.append(iconNode(m.icon), body, check);
        if (m.selectable) {
          row.addEventListener('click', async (e) => {
            e.stopPropagation();
            if (typeof host?.chatsSetLocalModel === 'function') {
              const next = await host.chatsSetLocalModel(m.id).catch(() => null);
              if (next?.ok) applyLocalCatalog(next);
            }
          });
        }
        nodes.push(row);
      }
      if (activeModel && activeModel.family === fam.id && activeModel.selectable) {
        const curEffort = localCatalog.efforts?.[activeModel.id] ?? activeModel.defaultEffort;
        const effortBox = buildEffortBox(activeModel, curEffort);
        if (effortBox) nodes.push(el('div', 'gem-popover__divider'), effortBox);
      }
      localModelPop.replaceChildren(...nodes);
      return;
    }
  }

  nodes.push(el('div', 'gem-popover__title', 'Локальные модели'));
  const isAuto = selectedId === 'auto';
  const autoRow = el('button', `gem-popover__item${isAuto ? ' is-selected' : ''}`);
  autoRow.type = 'button';
  autoRow.setAttribute('role', 'menuitemradio');
  autoRow.setAttribute('aria-checked', String(isAuto));
  const autoBody = el('span', 'gem-popover__body');
  autoBody.append(
    el('strong', '', localCatalog.auto?.title || 'Авто · мозг Альтаир'),
    el('small', '', localCatalog.auto?.subtitle || 'База: Inkling 64K Turbo + воркер Qwen 4'),
  );
  const autoCheck = el('span', 'gem-popover__check', '✓');
  autoCheck.setAttribute('aria-hidden', 'true');
  autoRow.append(iconNode('ollama'), autoBody, autoCheck);
  autoRow.addEventListener('click', async () => {
    if (typeof host?.chatsSetLocalModel === 'function') {
      const next = await host.chatsSetLocalModel('auto').catch(() => null);
      if (next?.ok) applyLocalCatalog(next);
    }
    closeLocalPopover();
  });
  nodes.push(autoRow, el('div', 'gem-popover__divider'), el('div', 'gem-popover__title', 'Семейства моделей'));

  for (const fam of families) {
    const isFamSelected = activeModel?.family === fam.id;
    const famSub = isFamSelected
      ? `Выбрано: ${activeModel.title}`
      : (fam.selectableCount > 0 ? fam.subtitle : 'Нет доступных моделей на ПК');
    const row = el('button', `gem-popover__item${isFamSelected ? ' is-selected' : ''}`);
    row.type = 'button';
    const body = el('span', 'gem-popover__body');
    body.append(el('strong', '', fam.label), el('small', '', famSub));
    const chev = el('span', 'gem-popover__chev', '›');
    chev.setAttribute('aria-hidden', 'true');
    row.append(iconNode(fam.icon), body, chev);
    row.addEventListener('click', (e) => {
      e.stopPropagation();
      localMenuFamily = fam.id;
      renderLocalPopover();
    });
    nodes.push(row);
  }

  const allSelectable = families.flatMap((f) => f.models || []).filter((m) => m.selectable);
  const effortTarget = (activeModel && activeModel.selectable)
    ? activeModel
    : (isAuto ? (allSelectable.find((m) => m.id === 'inkling') || allSelectable[0]) : null);
  if (effortTarget) {
    const curEffort = localCatalog.efforts?.[effortTarget.id] ?? effortTarget.defaultEffort;
    const effortBox = buildEffortBox(effortTarget, curEffort);
    if (effortBox) nodes.push(el('div', 'gem-popover__divider'), effortBox);
  }
  // in «Авто» the worker's box as well: its 🧠 button sits there
  const workerModel = isAuto ? allSelectable.find((m) => m.family === 'qwen') : null;
  if (workerModel && workerModel !== effortTarget) {
    const workerBox = buildEffortBox(workerModel, localCatalog.efforts?.[workerModel.id] ?? workerModel.defaultEffort);
    if (workerBox) nodes.push(el('div', 'gem-popover__divider'), workerBox);
  }
  localModelPop.replaceChildren(...nodes);
}

function applyLocalCatalog(cat) {
  if (!cat || !Array.isArray(cat.families)) return;
  localCatalog = cat;
  renderLocalButton(cat);
  renderLocalPopover();
}

if (localModelBtn) {
  localModelBtn.addEventListener('click', () => {
    localMenuFamily = null;
    if (localCatalog) renderLocalPopover();
    else if (typeof host?.chatsLocalCatalog === 'function') {
      host.chatsLocalCatalog().then(applyLocalCatalog).catch(() => {});
    }
  });
}
if (typeof host?.chatsLocalCatalog === 'function') host.chatsLocalCatalog().then(applyLocalCatalog).catch(() => {});
if (typeof host?.onLocalCatalogChanged === 'function') host.onLocalCatalogChanged(applyLocalCatalog);

const callFeedItems = [];
const callLiveSteps = new Map();
let callFeedChatId = '';

function buildCallFeedNodes() {
  const out = [];
  for (const item of callFeedItems) {
    if (item.kind === 'divider') {
      const li = document.createElement('li');
      li.className = 'call-divider';
      li.textContent = item.label;
      out.push(li);
    } else if (item.kind === 'tool') {
      if (item.userText) {
        const u = document.createElement('li');
        u.className = 'line line--you';
        u.textContent = item.userText;
        out.push(u);
      }
      const a = document.createElement('li');
      a.className = 'line line--her';
      if (item.steps?.length || item.tools?.length) {
        const strip = document.createElement('div');
        strip.className = 'call-steps-strip';
        const list = item.steps?.length ? item.steps : item.tools.map((name) => ({ label: name, state: 'done' }));
        for (const st of list) {
          const chip = document.createElement('span');
          chip.className = `call-step-chip is-${st.state || 'done'}`;
          chip.textContent = st.target ? `${st.label} · ${String(st.target).slice(0, 40)}` : st.label;
          strip.appendChild(chip);
        }
        a.appendChild(strip);
      }
      if (item.thinking) {
        const tBtn = document.createElement('button');
        tBtn.type = 'button';
        tBtn.className = 'line__think-pill';
        tBtn.textContent = 'Ход размышлений';
        tBtn.addEventListener('click', () => openThinkModal(item.thinking, { model: item.model }));
        a.appendChild(tBtn);
      }
      const body = document.createElement('div');
      body.className = 'line__text';
      body.textContent = item.reply || '';
      a.appendChild(body);
      if (item.artifacts?.length) {
        const wrap = document.createElement('div');
        renderArtifacts(wrap, item.artifacts, {});
        a.appendChild(wrap);
      }
      out.push(a);
    } else if (item.kind === 'transcript') {
      const li = document.createElement('li');
      li.className = 'call-transcript-card';
      const info = document.createElement('div');
      info.className = 'call-transcript-card__info';
      const title = document.createElement('span');
      title.className = 'call-transcript-card__title';
      title.textContent = item.filename || 'Транскрипт звонка.md';
      const meta = document.createElement('span');
      meta.className = 'call-transcript-card__meta';
      const where = item.vaultFile ? 'Зашифровано в Vault' : (item.obsidianPath ? 'Сохранено в чат и Obsidian' : 'Временный звонок');
      meta.textContent = `Реплик: ${item.turnsCount} · С инструментами: ${item.toolTurnsCount} · ${Math.round(item.durationSec)} с · ${where}`;
      info.append(title, meta);
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'call-transcript-card__btn';
      btn.textContent = 'Открыть .md';
      btn.addEventListener('click', () => item.onOpen?.());
      li.append(info, btn);
      out.push(li);
    }
  }
  if (callLiveSteps.size) {
    const liveLi = document.createElement('li');
    liveLi.className = 'line line--her';
    const strip = document.createElement('div');
    strip.className = 'call-steps-strip';
    for (const st of callLiveSteps.values()) {
      const chip = document.createElement('span');
      chip.className = `call-step-chip is-${st.state || 'running'}`;
      chip.textContent = st.target ? `${st.label} · ${String(st.target).slice(0, 40)}` : st.label;
      strip.appendChild(chip);
    }
    liveLi.appendChild(strip);
    out.push(liveLi);
  }
  return out;
}

const liveCall = initDesktopLiveCall({
  host,
  getChatContext: () => {
    const allModels = localCatalog?.families?.flatMap((f) => f.models || []) || [];
    const active = allModels.find((m) => m.id === localCatalog?.activeModel);
    const effortModel = (active && active.selectable)
      ? active
      : (allModels.find((m) => m.selectable && m.id === 'inkling') || allModels.find((m) => m.selectable));
    const activeEffort = effortModel ? (localCatalog?.efforts?.[effortModel.id] ?? effortModel.defaultEffort) : undefined;
    const activeChat = chats.find((c) => c.id === current);
    const hist = Array.isArray(activeChat?.messages)
      ? activeChat.messages.filter((m) => m && ['user', 'assistant'].includes(m.role) && m.content).map((m) => ({ role: m.role, content: m.content })).slice(-20)
      : [];
    return {
      chatId: current || '',
      mode: chatMode === 'capri' ? 'chat' : chatMode,
      privateMode: chatMode === 'private',
      ephemeral: Boolean(temporary),
      model: active?.model || localCatalog?.activeModel || 'auto',
      effort: activeEffort,
      history: hist,
    };
  },
  appendDivider: (label) => {
    if (!current) following = true;
    if (callFeedItems.some((x) => x.kind === 'transcript') && label.startsWith('Начат')) {
      callFeedItems.length = 0;
    }
    callFeedChatId = current || '';
    callFeedItems.push({ kind: 'divider', label });
    renderLog();
  },
  onLiveActivityStep: (step) => {
    if (!step) {
      callLiveSteps.clear();
    } else {
      callLiveSteps.set(step.id, step);
    }
    renderLog(true);
  },
  appendToolTurn: ({ userText, reply, tools, steps, thinking, artifacts, model }) => {
    callLiveSteps.clear();
    callFeedItems.push({ kind: 'tool', userText, reply, tools, steps, thinking, artifacts, model });
    renderLog();
  },
  appendTranscriptCard: ({ callId, filename, turnsCount, toolTurnsCount, durationSec, obsidianPath, vaultFile, savedChatId, onOpen }) => {
    callLiveSteps.clear();
    if (savedChatId) callFeedChatId = savedChatId;
    callFeedItems.push({ kind: 'transcript', callId, filename, turnsCount, toolTurnsCount, durationSec, obsidianPath, vaultFile, onOpen });
    if (savedChatId) {
      current = savedChatId;
      following = true;
      load();
    } else {
      renderLog();
    }
  },
  openMarkdownPreview: (title, markdown) => {
    openThinkModal(markdown, { model: title });
  },
});

renderControls();
load();
loadCloudSessions();
input.focus();
import { mountQuotaStrip } from './quota-view.js';
import { connectAgentActivity } from './agent-activity.js';
