import { loadAgentHub } from './agent-hub.js';

// Her hub (chats.html): Chats (chats-window.js); Plans, her planner (meetings,
// tasks, reminders, notes: what you, Claude and Codex put in it), with a meeting sent on to Proton
// Calendar; Settings, her tray menu laid out by section (main.js menuModel: the same items, clicked
// by their path, so the two never drift apart). Text from the planner goes in as text, never markup.

import { pick, byDay, protonPhrase, fromInput, when } from './plans.js';

const T = {
  ru: {
    tabs: { chats: 'Чаты', agents: 'Агенты', plans: 'Планы', gallery: 'Галерея', settings: 'Настройки' },
    kinds: { event: 'Встреча', task: 'Задача', reminder: 'Напоминание', note: 'Заметка' },
    views: { soon: 'Впереди', done: 'Сделано', all: 'Всё' },
    title: 'Что записать', at: 'Когда', end: 'До', notes: 'Подробности', add: 'Добавить',
    empty: 'Пусто. Добавь сверху или попроси Капри, Claude или Codex.', undated: 'Без даты', today: 'Сегодня', tomorrow: 'Завтра',
    done: 'Готово', proton: 'В Proton', sent: 'Отправлено Капри', obsidian: 'Obsidian', isDone: 'сделано',
    galleryNote: 'Что она скинула: попроси в чате «скинь фото» — на ПК или с телефона.', galleryEmpty: 'Пока пусто.',
    needAt: 'Нужно время.', needTitle: 'Нужно название.', failed: 'Не вышло: ', main: 'Главное', settingsNote: 'То же, что в меню у трея и по правому клику на Капри.',
    railCollapse: 'Свернуть меню', railExpand: 'Развернуть меню',
  },
  en: {
    tabs: { chats: 'Chats', agents: 'Agents', plans: 'Plans', gallery: 'Gallery', settings: 'Settings' },
    kinds: { event: 'Meeting', task: 'Task', reminder: 'Reminder', note: 'Note' },
    views: { soon: 'Ahead', done: 'Done', all: 'All' },
    title: 'What to note', at: 'When', end: 'Until', notes: 'Details', add: 'Add',
    empty: 'Nothing here. Add one above, or ask Capri, Claude or Codex.', undated: 'No date', today: 'Today', tomorrow: 'Tomorrow',
    done: 'Done', proton: 'To Proton', sent: 'Sent to Capri', obsidian: 'Obsidian', isDone: 'done',
    galleryNote: 'What she sent: ask her for a photo in chat, here or on the phone.', galleryEmpty: 'Nothing yet.',
    needAt: 'It needs a time.', needTitle: 'It needs a title.', failed: 'Didn’t work: ', main: 'Main', settingsNote: 'The same as her tray menu and her right-click menu.',
    railCollapse: 'Collapse menu', railExpand: 'Expand menu',
  },
};
const lang = new URLSearchParams(location.search).get('lang') || 'en';
const t = T[lang] || T.en;
const host = window.host;
document.querySelector('#open-quotas').onclick = () => host.openQuotas();
// her browser: the window opens on her page; a check she asked you to pass shows as a badge until done
{
  const btn = document.querySelector('#open-browser');
  const badge = btn?.querySelector('.hud__browser-badge');
  if (btn) btn.onclick = () => { host.browserShow?.(); if (badge) badge.hidden = true; };
  host.onBrowserHelp?.((req) => {
    if (!badge) return;
    badge.hidden = !req?.open;
    badge.textContent = req?.open ? '!' : '';
    btn.title = req?.open ? `Нужна твоя помощь: ${req.host || 'проверка'} — открой и пройди её` : 'Браузер Альтаир';
  });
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

// ---------------------------------------------------------------- tabs

const TABS = ['chats', 'plans', 'gallery', 'settings', 'agents'];
const tabsEl = document.querySelector('.hud__tabs');
const shown = { plans: false, gallery: false, settings: false };
let tab = 'chats';

function select(name) {
  if (!TABS.includes(name)) name = 'chats';
  tab = name;
  for (const b of tabsEl.children) {
    const active = b.dataset.tab === name;
    b.classList.toggle('is-current', active);
    if (active) b.setAttribute('aria-current', 'page');
    else b.removeAttribute('aria-current');
  }
  for (const plate of document.querySelectorAll('.hud__plate')) plate.hidden = plate.dataset.tab !== name;
  document.querySelector('.hud__title').textContent = t.tabs[name];
  document.querySelector('.hud__new').hidden = name !== 'chats';
  document.querySelector('.hud__count').hidden = name !== 'chats';
  if (name === 'plans') loadPlans();
  if (name === 'gallery') loadGallery();
  if (name === 'settings') loadMenu();
  if (name === 'agents') loadAgentHub();
  shown[name] = true;
}

const TAB_ICONS = { chats: '◌', agents: '◈', plans: '◷', gallery: '◫', settings: '⚙' };
for (const name of TABS) {
  const b = el('button', 'hud__tab');
  b.type = 'button';
  b.dataset.tab = name;
  b.title = t.tabs[name];
  const icon = el('span', 'hud__tab-icon', TAB_ICONS[name] || '•');
  icon.setAttribute('aria-hidden', 'true');
  b.append(icon, el('span', 'hud__tab-label', t.tabs[name]));
  b.addEventListener('click', () => select(name));
  tabsEl.append(b);
}
const hudEl = document.querySelector('.hud');
const railToggle = document.querySelector('.hud__rail-toggle');
if (hudEl && railToggle) {
  const applyRail = (collapsed) => {
    hudEl.classList.toggle('is-rail-collapsed', collapsed);
    railToggle.setAttribute('aria-expanded', String(!collapsed));
    const label = collapsed ? t.railExpand : t.railCollapse;
    railToggle.setAttribute('aria-label', label);
    railToggle.title = label;
  };
  applyRail(localStorage.getItem('capri.hub.railCollapsed') === '1');
  railToggle.addEventListener('click', () => {
    const next = !hudEl.classList.contains('is-rail-collapsed');
    localStorage.setItem('capri.hub.railCollapsed', next ? '1' : '0');
    applyRail(next);
  });
}
addEventListener('keydown', (e) => {
  if (e.ctrlKey && /^[12345]$/.test(e.key)) select(TABS[Number(e.key) - 1]);
});

// ---------------------------------------------------------------- gemini popovers (+ menu & model selector)

function closeAllPopovers() {
  for (const pop of document.querySelectorAll('.gem-popover')) pop.hidden = true;
  for (const btn of document.querySelectorAll('[data-menu]')) btn.setAttribute('aria-expanded', 'false');
}

function syncAgentsModelMenu() {
  const selectEl = document.querySelector('.agents__model');
  const trigger = document.querySelector('[data-menu="agents-models"]');
  const listEl = document.querySelector('[data-model-list="agents"]');
  if (!selectEl || !trigger || !listEl) return;
  const labelEl = trigger.querySelector('.gem-model-btn__label');
  const selectedOpt = selectEl.selectedOptions[0] || selectEl.options[0];
  if (labelEl) labelEl.textContent = selectedOpt ? selectedOpt.textContent : 'Модель';
  trigger.disabled = selectEl.disabled || selectEl.options.length === 0;
  listEl.replaceChildren(...Array.from(selectEl.options).map((opt) => {
    const active = opt.value === selectEl.value;
    const item = el('button', `gem-popover__item${active ? ' is-selected' : ''}`);
    item.type = 'button';
    item.setAttribute('role', 'menuitemradio');
    item.setAttribute('aria-checked', String(active));
    const body = el('span', 'gem-popover__body');
    body.append(el('strong', '', opt.textContent));
    const check = el('span', 'gem-popover__check', '✓');
    check.setAttribute('aria-hidden', 'true');
    item.append(body, check);
    item.addEventListener('click', () => {
      selectEl.value = opt.value;
      selectEl.dispatchEvent(new Event('change', { bubbles: true }));
      syncAgentsModelMenu();
      closeAllPopovers();
    });
    return item;
  }));
}

for (const btn of document.querySelectorAll('[data-menu]')) {
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    const name = btn.dataset.menu;
    const pop = document.querySelector(`[data-popover="${name}"]`);
    if (!pop) return;
    const wasOpen = !pop.hidden;
    closeAllPopovers();
    if (!wasOpen) {
      if (name === 'agents-models') syncAgentsModelMenu();
      pop.hidden = false;
      btn.setAttribute('aria-expanded', 'true');
    }
  });
}

document.addEventListener('click', (e) => {
  if (e.target.closest('.gem-menu-wrap')) return;
  closeAllPopovers();
});

addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    const openPop = document.querySelector('.gem-popover:not([hidden])');
    if (openPop) {
      e.stopImmediatePropagation();
      closeAllPopovers();
    }
  }
}, true);

for (const item of document.querySelectorAll('[data-plus-action]')) {
  item.addEventListener('click', () => {
    const action = item.dataset.plusAction;
    closeAllPopovers();
    if (action === 'new-chat') document.querySelector('.hud__new')?.click();
    if (action === 'voice') document.querySelector('.log__mic')?.click();
    if (action === 'open-agents') select('agents');
    if (action === 'agents-attach') document.querySelector('.agents__attach')?.click();
  });
}

for (const item of document.querySelectorAll('[data-chat-mode]')) {
  item.addEventListener('click', () => {
    const mode = item.dataset.chatMode;
    closeAllPopovers();
    if (mode === 'agents') select('agents');
  });
}

const agentsModelSelect = document.querySelector('.agents__model');
if (agentsModelSelect) {
  const observer = new MutationObserver(syncAgentsModelMenu);
  observer.observe(agentsModelSelect, { childList: true, attributes: true, attributeFilter: ['disabled'] });
  agentsModelSelect.addEventListener('change', syncAgentsModelMenu);
  syncAgentsModelMenu();
}

// ---------------------------------------------------------------- plans

const plansEl = document.querySelector('.plans__list');
const form = document.querySelector('.plans__form');
const kindEl = form.querySelector('.plans__kind');
const titleEl = form.querySelector('.plans__title');
const atEl = form.querySelector('.plans__at');
const endEl = form.querySelector('.plans__end');
const notesEl = form.querySelector('.plans__notes');
const errEl = document.querySelector('.plans__error');
const viewsEl = document.querySelector('.plans__views');
let view = 'soon';
const sent = new Set(); // meetings sent on to Proton this time

for (const [kind, label] of Object.entries(t.kinds)) kindEl.append(Object.assign(el('option', '', label), { value: kind }));
titleEl.placeholder = t.title;
notesEl.placeholder = t.notes;
form.querySelector('.plans__at-label').textContent = t.at;
form.querySelector('.plans__end-label').textContent = t.end;
form.querySelector('.plans__add').textContent = t.add;

function fitForm() {
  const kind = kindEl.value;
  form.querySelector('.plans__when').hidden = kind === 'note';
  form.querySelector('.plans__until').hidden = kind !== 'event';
}
kindEl.addEventListener('change', fitForm);
fitForm();

for (const [name, label] of Object.entries(t.views)) {
  const b = el('button', 'plans__view', label);
  b.type = 'button';
  b.addEventListener('click', () => {
    view = name;
    loadPlans();
  });
  b.dataset.view = name;
  viewsEl.append(b);
}

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  errEl.hidden = true;
  const kind = kindEl.value;
  const title = titleEl.value.trim();
  const at = fromInput(atEl.value);
  if (!title) return fail(t.needTitle);
  if ((kind === 'event' || kind === 'reminder') && !at) return fail(t.needAt);
  const input = { kind, title, notes: notesEl.value.trim() };
  if (kind === 'event') Object.assign(input, { start: at, end: fromInput(endEl.value) });
  if (kind === 'task' && at) input.due = at;
  if (kind === 'reminder') input.at = at;
  try {
    await host.createPlan(input);
    titleEl.value = '';
    notesEl.value = '';
    loadPlans();
  } catch (err) {
    fail(t.failed + String(err.message || err).replace(/^Error invoking remote method '[^']+': (?:\w*Error: )?/, ''));
  }
});

function fail(text) {
  errEl.textContent = text;
  errEl.hidden = false;
}

function dayLabel(day) {
  if (day === null) return t.undated;
  const today = new Date().setHours(0, 0, 0, 0);
  if (day === today) return t.today;
  if (day === today + 86400000) return t.tomorrow;
  return new Date(day).toLocaleDateString(lang, { weekday: 'long', day: 'numeric', month: 'long' });
}

function planRow(p) {
  const row = el('li', `plan plan--${p.kind}${p.status === 'done' ? ' is-done' : ''}`);
  const dated = p.kind !== 'note' && !(p.kind === 'task' && p.due == null);
  const hm = (at) => new Date(at).toLocaleTimeString(lang, { hour: '2-digit', minute: '2-digit' });
  row.append(el('span', 'plan__time', dated ? `${hm(when(p))}${p.end ? `–${hm(p.end)}` : ''}` : ''));
  row.append(el('span', 'plan__kind', t.kinds[p.kind] || p.kind));
  const body = el('span', 'plan__body');
  body.append(el('span', 'plan__title', p.title));
  if (p.notes) body.append(el('span', 'plan__notes', p.notes));
  row.append(body);
  const actions = el('span', 'plan__actions');
  if (p.status === 'done') actions.append(el('span', 'plan__state', t.isDone));
  else if (p.kind === 'task' || p.kind === 'reminder') {
    actions.append(button(t.done, '', async () => {
      await host.completePlan(p.id);
      loadPlans();
    }));
  }
  if (p.kind === 'event' && p.status === 'open') {
    actions.append(sent.has(p.id) ? el('span', 'plan__state', t.sent) : button(t.proton, 'is-primary', () => {
      // to her chat, as if you said it: Claude or Codex opens Proton and fills it, you press Create
      host.chatsSend(protonPhrase(p, lang));
      sent.add(p.id);
      select('chats');
    }));
  }
  if (p.kind === 'note' && p.obsidian) actions.append(button(t.obsidian, '', () => host.openPlanNote(p.id)));
  row.append(actions);
  return row;
}

async function loadPlans() {
  for (const b of viewsEl.children) b.classList.toggle('is-current', b.dataset.view === view);
  let plans = [];
  try {
    plans = await host.listPlans({});
  } catch (err) {
    fail(t.failed + err.message);
  }
  plansEl.replaceChildren();
  const list = pick(plans, view);
  if (!list.length) plansEl.append(el('li', 'plans__empty', t.empty));
  for (const { day, plans: of } of byDay(list)) {
    plansEl.append(el('li', 'plans__day', dayLabel(day)));
    for (const p of of) plansEl.append(planRow(p));
  }
}

host.onPlansChanged(() => {
  if (tab === 'plans') loadPlans();
});

// ---------------------------------------------------------------- gallery: what she sent (main.js photoTask)

const gridEl = document.querySelector('.gallery__grid');
const bigEl = document.querySelector('.gallery__big');
const bigActionsEl = bigEl.querySelector('.gallery__actions');
let bigItem = null;
document.querySelector('.gallery__note').textContent = t.galleryNote;
bigEl.addEventListener('click', () => {
  bigEl.hidden = true;
  bigEl.querySelector('video')?.pause();
  bigItem = null;
});
if (bigActionsEl) bigActionsEl.addEventListener('click', (e) => e.stopPropagation());

function renderGalleryActions(p) {
  if (!bigActionsEl) return;
  bigActionsEl.replaceChildren();
  if (!p) return;
  if (typeof host.gallerySave === 'function') {
    bigActionsEl.append(button(lang === 'ru' ? 'Сохранить' : 'Save', '', () => host.gallerySave(p.name)));
  }
  if (!p.video && typeof host.galleryCopy === 'function') {
    const copyBtn = button(lang === 'ru' ? 'Копировать' : 'Copy', '', async () => {
      if (await host.galleryCopy(p.name)) {
        copyBtn.textContent = lang === 'ru' ? 'Скопировано' : 'Copied';
        setTimeout(() => { copyBtn.textContent = lang === 'ru' ? 'Копировать' : 'Copy'; }, 1200);
      }
    });
    bigActionsEl.append(copyBtn);
  }
  if (typeof host.galleryReveal === 'function') {
    bigActionsEl.append(button(lang === 'ru' ? 'В папке' : 'Reveal', '', () => host.galleryReveal(p.name)));
  }
  if (typeof host.galleryDelete === 'function') {
    let timer = null;
    const delBtn = button(lang === 'ru' ? 'Удалить' : 'Delete', '', async () => {
      if (delBtn.dataset.confirm !== '1') {
        delBtn.dataset.confirm = '1';
        delBtn.classList.add('is-danger');
        delBtn.textContent = lang === 'ru' ? 'Удалить навсегда?' : 'Delete for good?';
        clearTimeout(timer);
        timer = setTimeout(() => {
          delBtn.dataset.confirm = '';
          delBtn.classList.remove('is-danger');
          delBtn.textContent = lang === 'ru' ? 'Удалить' : 'Delete';
        }, 2500);
        return;
      }
      clearTimeout(timer);
      const res = await host.galleryDelete(p.name);
      if (res?.ok) {
        bigEl.hidden = true;
        bigEl.querySelector('video')?.pause();
        bigItem = null;
        loadGallery();
      }
    });
    bigActionsEl.append(delBtn);
  }
}

async function loadGallery() {
  const list = await host.galleryList().catch(() => []);
  gridEl.replaceChildren();
  if (!list.length) gridEl.append(el('li', 'plans__empty', t.galleryEmpty));
  for (const p of list) {
    const item = el('li', 'gallery__item');
    const img = el(p.video ? 'video' : 'img'); // a clip ("скинь видео"): looped, silent
    img.src = `capri://gallery/${p.name}`;
    if (p.video) Object.assign(img, { muted: true, loop: true, autoplay: true, playsInline: true });
    else Object.assign(img, { loading: 'lazy', alt: p.said });
    item.title = p.said;
    item.append(img);
    item.addEventListener('click', () => {
      const bigImg = bigEl.querySelector('img');
      const bigClip = bigEl.querySelector('video');
      bigImg.hidden = Boolean(p.video);
      bigClip.hidden = !p.video;
      if (p.video) {
        bigClip.src = img.src;
        bigClip.play().catch(() => {});
      } else {
        bigClip.pause();
        bigImg.src = img.src;
      }
      bigEl.querySelector('figcaption').textContent = p.said;
      bigItem = p;
      renderGalleryActions(p);
      bigEl.hidden = false;
    });
    gridEl.append(item);
  }
}

host.onGalleryChanged(() => {
  if (tab === 'gallery') loadGallery();
});

// ---------------------------------------------------------------- settings: her tray menu, by section

const settingsEl = document.querySelector('.settings');

// a row for one item: a toggle, a choice, a button, or a line to read
function itemRow(item) {
  if (item.type === 'separator') return null;
  if (item.items) return section(item.label, item.items, true);
  const click = () => host.hubClick(item.id);
  if (!item.enabled) return el('p', 'setting setting--info', item.label);
  if (item.type === 'checkbox') {
    const b = button(`${item.checked ? '■' : '□'} ${item.label}`, `setting setting--toggle${item.checked ? ' is-on' : ''}`, click);
    b.setAttribute('aria-pressed', String(Boolean(item.checked)));
    return b;
  }
  if (item.type === 'radio') {
    const b = button(item.label, `setting setting--choice${item.checked ? ' is-on' : ''}`, click);
    b.setAttribute('aria-pressed', String(Boolean(item.checked)));
    return b;
  }
  return button(item.label, 'setting setting--action', click);
}

function section(title, items, nested = false) {
  const box = el(nested ? 'div' : 'section', nested ? 'settings__sub' : 'settings__card');
  box.append(el(nested ? 'h3' : 'h2', 'settings__head', title));
  let group = null; // radios side by side
  for (const item of items) {
    const row = itemRow(item);
    if (!row) {
      group = null;
      continue;
    }
    if (item.type === 'radio') {
      if (!group) box.append(group = el('div', 'settings__choices'));
      group.append(row);
    } else {
      group = null;
      box.append(row);
    }
  }
  return box;
}

async function loadMenu() {
  const menu = await host.hubMenu();
  const scroll = settingsEl.scrollTop;
  settingsEl.replaceChildren(el('p', 'settings__note', t.settingsNote));
  // what isn't in a submenu, in one card up top; each submenu, a card of its own
  const loose = menu.filter((i) => !i.items && i.type !== 'separator');
  const grid = el('div', 'settings__grid');
  if (loose.length) grid.append(section(t.main, loose));
  for (const item of menu.filter((i) => i.items)) grid.append(section(item.label, item.items));
  settingsEl.append(grid);
  settingsEl.scrollTop = scroll;
}

// her window style (her menu: Night City, Classic, Arasaka × Nothing), the same as on the overlay
async function applyTheme() {
  const { theme } = await host.getConfig();
  document.documentElement.dataset.theme = theme || 'nightcity';
}

host.onHubMenu(() => {
  applyTheme(); // the menu is rebuilt on every change of hers, a new style included
  if (tab === 'settings') loadMenu();
});
applyTheme();

select(new URLSearchParams(location.search).get('tab') || 'chats');
