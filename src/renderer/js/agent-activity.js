// The action feed of a turn (2.9 part 3), in the chat right under the question, in place of «Думаю…».
// Gemini's rhythm: the last three steps, older ones fading, the whole chain on a tap of the head line
// (kept open across updates). Codex's details: a step opens its safe command and output. Claude's
// history: errors are red, and the last chain of each chat survives a reopen (localStorage, never the
// model's context). Logos: brand-logos.js.
import { brandSvg } from './brand-logos.js';
import { quotaBrand } from './quota-scale.js';
import { iconSvg } from './step-icons.js';

const phases = {
  memory: 'Подбираю контекст из памяти', tools: 'Готовлю инструменты', connectors: 'Подключаю коннекторы',
  attachments: 'Разбираю вложения', generation: 'Пишу ответ', responseReady: 'Проверяю готовность ответа',
};
const tools = { Read: 'Прочитано', Grep: 'Поиск по файлам', Glob: 'Поиск файлов', WebSearch: 'Google Search', WebFetch: 'Чтение страницы', TodoWrite: 'План задачи' };
const KINDS = new Set(['thinking', 'message', 'command', 'tool', 'file', 'skill', 'plugin', 'connector', 'search', 'worker']);
const states = { running: 'Думаю…', awaiting: 'Ждёт подтверждения', done: 'Готово', failed: 'Ошибка', stopped: 'Остановлено' };
const STORE = 'altai.activity.v1';

export function stepLabel(step) {
  const progress = step.state === 'running' && step.detail?.progress;
  if (progress?.text) {
    const { current, total, text } = progress;
    return Number.isInteger(current) && Number.isInteger(total) ? `Шаг ${current} из ${total} · ${text}` : text;
  }
  if (step.label) return String(step.label);
  const first = (s) => String(s || '').split('\n')[0].slice(0, 90);
  switch (step.kind) {
    case 'phase': return phases[step.name] || `Этап ${step.name}`;
    case 'thinking': return 'Обрабатываю запрос';
    case 'message': return step.text || '';
    case 'command': return `Выполнено ${first(step.detail?.command) || step.name || 'команда'}`;
    case 'file': return `Изменено ${(step.files || []).join(', ')}`;
    case 'skill': return `Навык: ${step.name}`;
    case 'plugin': return `Подключён плагин ${step.name}`;
    case 'connector': return `Коннектор: ${step.name}`;
    case 'search': return [tools[step.name] || step.name, step.detail?.input].filter(Boolean).join(' · ');
    case 'tool': return step.files?.length ? `${tools[step.name] || step.name} ${step.files.join(', ')}` : tools[step.name] || `Инструмент: ${step.name}`;
    default: return step.name || '';
  }
}

function logoFor(step) {
  if (step.icon) {
    const icon = iconSvg(step.icon);
    if (icon) return icon;
  }
  if (step.kind === 'search' && /websearch|google/i.test(step.name || '')) return brandSvg('google');
  return brandSvg(quotaBrand(step.source));
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function turnRow(turn) {
  const row = el('li', 'agent-activity');
  const head = el('button', 'agent-activity__head');
  head.type = 'button';
  const status = el('span', 'agent-activity__status');
  status.setAttribute('role', 'status');
  const chevron = el('span', 'agent-activity__chevron');
  head.append(status, chevron);
  head.onclick = () => { turn.expanded = !turn.expanded; render(turn); };
  const list = el('ol', 'agent-activity__list');
  row.append(head, list);
  return { row, head, status, chevron, list };
}

function groupSteps(steps) {
  const out = [];
  const groups = { plugin: null, skill: null };
  for (const step of steps) {
    if (step.kind !== 'plugin' && step.kind !== 'skill') {
      out.push(step);
      continue;
    }
    let g = groups[step.kind];
    if (!g) {
      g = {
        id: `__group_${step.kind}s__`,
        kind: step.kind,
        name: `${step.kind}s`,
        icon: step.kind === 'skill' ? 'sparkle' : 'attach',
        state: 'done',
        groupItems: [],
      };
      groups[step.kind] = g;
      out.push(g);
    }
    g.groupItems.push(step);
    if (step.state === 'failed') g.state = 'failed';
    else if (step.state === 'running' && g.state !== 'failed') g.state = 'running';
    else if (step.state === 'awaiting' && g.state === 'done') g.state = 'awaiting';
    g.label = `${step.kind === 'plugin' ? 'Плагины подключены' : 'Скиллы подключены'} · ${g.groupItems.length}`;
  }
  return out;
}

function render(turn) {
  const steps = groupSteps([...turn.steps.values()]);
  const active = [...steps].reverse().find((s) => (s.state === 'awaiting' || s.state === 'running') && s.kind !== 'message');
  const bgActive = [...steps].reverse().find((s) => s.background && (s.state === 'awaiting' || s.state === 'running'));
  turn.status.textContent = turn.state === 'running'
    ? (active ? (active.state === 'awaiting' ? `${stepLabel(active)} · ${states.awaiting}` : stepLabel(active)) : states.running)
    : (bgActive ? (bgActive.state === 'awaiting' ? `${stepLabel(bgActive)} · ${states.awaiting}` : stepLabel(bgActive)) : (states[turn.state] || ''));
  turn.chevron.textContent = steps.length ? (turn.expanded ? '⌄' : '›') : '';
  turn.head.setAttribute('aria-expanded', String(Boolean(turn.expanded)));
  const shown = turn.expanded ? steps : steps.slice(-3);
  turn.list.replaceChildren(...shown.map((step, index) => {
    const item = el('li', `agent-activity__step is-${step.state}${step.kind === 'message' ? ' is-message' : ''}`);
    if (!turn.expanded) item.style && (item.style.opacity = String([1, 0.62, 0.38][shown.length - 1 - index] ?? 0.38));
    const logo = el('span', 'agent-activity__logo');
    const svg = logoFor(step);
    if (/^[a-z0-9_]{1,48}$/.test(step.logoId || '')) {
      const img = el('img', '');
      img.src = new URL(`../assets/logos/${step.logoId}.svg`, import.meta.url).href;
      img.alt = '';
      logo.append(img);
    } else if (svg) logo.innerHTML = svg;
    const caption = el('span', 'agent-activity__caption', stepLabel(step));
    const pending = step.state === 'running' || step.state === 'awaiting';
    const statusText = pending && turn.state !== 'running'
      ? (step.background && step.state === 'running' ? 'В работе' : (turn.state === 'stopped' ? states.stopped : 'Без подтверждения'))
      : (step.kind === 'message' ? '' : (states[step.state] || ''));
    const state = el('span', 'agent-activity__status', statusText);
    item.append(logo, caption, state);
    const d = step.detail;
    const hasGroup = Array.isArray(step.groupItems) && step.groupItems.length > 0;
    const hasDetail = d && (d.command || d.target || d.input || d.output || Number.isInteger(d.exitCode));
    if (hasGroup || hasDetail || step.error) {
      item.tabIndex = 0;
      const buildDetailText = () => {
        if (hasGroup) {
          return step.groupItems.map((sub) => {
            const subState = sub.state && sub.state !== 'done' ? ` (${states[sub.state] || sub.state})` : '';
            return `• ${sub.label || sub.name}${subState}`;
          }).join('\n');
        }
        const meta = [d?.target && `→ ${d.target}`, Number.isInteger(d?.exitCode) && `exit ${d.exitCode}`].filter(Boolean).join(' · ');
        return [d?.command && `$ ${d.command}`, meta, d?.input, d?.output, step.error && `Ошибка: ${step.error}`]
          .filter(Boolean).join('\n\n');
      };
      if (turn.openDetails?.has(step.id)) {
        item.append(el('pre', 'agent-activity__detail', buildDetailText()));
      }
      item.onclick = () => {
        const open = item.querySelector?.('.agent-activity__detail');
        if (open) {
          turn.openDetails?.delete(step.id);
          return open.remove();
        }
        turn.openDetails?.add(step.id);
        item.append(el('pre', 'agent-activity__detail', buildDetailText()));
      };
    }
    return item;
  }));
}

function load() {
  try { return JSON.parse(globalThis.localStorage?.getItem(STORE) || '{}'); } catch { return {}; }
}

function save(id, turn) {
  try {
    const all = load();
    all[id] = { at: Date.now(), state: turn.state, steps: [...turn.steps.values()].slice(-60).map(({ detail, ...rest }) => ({ ...rest, ...(detail && { detail: {
      ...(detail.command && { command: String(detail.command).slice(0, 300) }),
      ...(detail.target && { target: String(detail.target).slice(0, 200) }),
      ...(detail.input && { input: String(detail.input).slice(0, 200) }),
      ...(Number.isInteger(detail.exitCode) && { exitCode: detail.exitCode }),
    } }) })) };
    const keys = Object.keys(all).sort((a, b) => all[b].at - all[a].at);
    for (const key of keys.slice(40)) delete all[key];
    globalThis.localStorage?.setItem(STORE, JSON.stringify(all));
  } catch { /* a full or blocked storage only loses the history marker */ }
}

export function connectAgentActivity(host, lines, currentId, subscribe = host.onAgentActivity) {
  const turns = new Map();
  const applyEvent = ({ id, runId, agent, event }) => {
    let turn = turns.get(id);
    if (event.kind === 'turn' && event.state === 'running' && turn?.runId !== runId) {
      turn?.row.remove();
      turns.delete(id);
      turn = { runId, state: 'running', expanded: false, transient: Boolean(event.transient), steps: new Map(), openDetails: new Set() };
      Object.assign(turn, turnRow(turn));
      turns.set(id, turn);
      if (turns.size > 24) turns.delete(turns.keys().next().value);
    }
    if (!turn || (runId && turn.runId && turn.runId !== runId)) return;
    if (event.transient) turn.transient = true;
    if (event.kind === 'turn') {
      turn.state = event.state;
      if (event.state !== 'running' && !turn.transient) save(id, turn);
    } else if (KINDS.has(event.kind) || (event.kind === 'phase' && Object.hasOwn(phases, event.name))) {
      const prev = turn.steps.get(event.id);
      const nextStep = { ...prev, ...event, source: event.source || agent || prev?.source, detail: event.detail || prev?.detail };
      if (prev?.background && event.background === undefined) nextStep.background = true;
      turn.steps.set(event.id, nextStep);
      if (turn.steps.size > 80) {
        const oldestFinished = [...turn.steps].find(([, step]) => step.state !== 'running');
        turn.steps.delete(oldestFinished?.[0] ?? turn.steps.keys().next().value);
      }
      if (turn.state !== 'running' && nextStep.background && !turn.transient) save(id, turn);
    }
    render(turn);
    if (id === currentId()) attach();
  };
  const attach = () => {
    const id = currentId();
    let turn = turns.get(id);
    if (!turn && id) {
      const kept = load()[id];
      if (kept?.steps?.length) {
        turn = { runId: null, state: kept.state || 'done', expanded: false, transient: false, steps: new Map(kept.steps.map((s) => [s.id, s])), openDetails: new Set() };
        Object.assign(turn, turnRow(turn));
        turns.set(id, turn);
        render(turn);
        if (typeof host.chatsActivityPending === 'function' && kept.steps.some((s) => s.background && (s.state === 'running' || s.state === 'awaiting'))) {
          host.chatsActivityPending(id).then((items) => {
            if (Array.isArray(items)) items.forEach((payload) => applyEvent(payload));
          }).catch(() => {});
        }
      }
    }
    if (turn?.row && turn.row.parentNode !== lines) lines.append(turn.row);
  };
  subscribe(applyEvent);
  return attach;
}
