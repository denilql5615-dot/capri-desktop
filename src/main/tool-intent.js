'use strict';

// Does this turn need a tool (terminal, documents, Docker, connectors)? E4B answers fast but almost
// never emits native tool calls, so on "auto" such a turn borrows the 26B (brains.js) and the next
// plain turn gives it back. Voice never cold-loads the 26B: only when it is already in memory.

const L = '(?<![а-яёa-z])';
// "через консоль", "в терминале", "powershell'ом", "выполни команду", "открой терминал"
const SHELL = '(?:консол|терминал|powershell|пауэршел|павершел|повершел|пш(?![а-яё])|cmd\\b|командн[а-яё]*\\s+строк|шелл|shell|bash|баш(?![а-яё]))';
const TERMINAL_RE = new RegExp([
  `${L}(?:через|в|во|из|с\\s+помощью)\\s+${SHELL}`,
  `${L}(?:открой|запусти|вруби|используй|юзай)\\s+${SHELL}`,
  `${L}(?:выполни|запусти|прогони|выведи)\\s+(?:эту\\s+|такую\\s+|вот\\s+)?(?:команд|скрипт)`,
  `${L}powershell`,
  '\\bterminal_run\\b',
  '\\b(?:in|via|through|using)\\s+(?:the\\s+)?(?:terminal|console|shell|powershell|cmd)\\b',
].join('|'), 'i');
// "создай документ / docx / pdf / таблицу / презентацию / отчёт в файл"
const DOCUMENT_RE = new RegExp(
  `${L}(?:создай|сделай|сгенерируй|собери|сохрани|подготовь|оформи|экспортируй|выгрузи|сверстай|напиши)(?![а-яё])[^.!?\\n]{0,40}`
  + '(?:документ|docx|ворд|word|pdf|пдф|xlsx|excel|эксел|таблиц|презентац|pptx|слайд|csv|файл)',
  'i',
);
const DOCKER_RE = new RegExp(
  `${L}(?:докер|docker)|${L}контейнер[а-яё]*\\s+(?:на\\s+пк|на\\s+\\.?107|запущен|статус|логи)`
  + `|${L}(?:запусти|останови|перезапусти|рестартни|покажи|глянь|проверь)\\s+(?:все\\s+)?контейнер`,
  'i',
);
// acting on files and folders on the PC: "удали папку …", "что лежит в папке D:\Capri"
const FILES_RE = new RegExp([
  `${L}(?:удали|создай|перемести|скопируй|переименуй|очисти|заархивируй|распакуй)(?![а-яё])[^.!?\\n]{0,30}(?:папк|каталог|директори|файл)`,
  `${L}что\\s+(?:лежит|есть|находится|хранится)\\s+в\\s+(?:папк|каталог|директори|[a-z]:[\\\\/])`,
  `${L}(?:покажи|глянь|выведи|перечисли|посмотри)(?![а-яё])[^.!?\\n]{0,30}(?:содержимое|список\\s+файлов|файлы\\s+в|папк[уеи])`,
].join('|'), 'i');
// "вызови terminal_run", "вызови инструмент"
const EXPLICIT_RE = new RegExp(
  '\\b(?:terminal_run|document_create|docker_control|connector_query|pc_tool_run|web_search|web_open|obsidian_search|comfy_generate|penpot_run|penpot_export|presenton_create|phone_action)\\b'
  + `|${L}вызови\\s+(?:инструмент|тул|tool|функци)`,
  'i',
);

const RULES = [
  ['terminal', TERMINAL_RE],
  ['explicit', EXPLICIT_RE],
  ['document', DOCUMENT_RE],
  ['docker', DOCKER_RE],
  ['files', FILES_RE],
];

/** { needs, terminal, reason }: reason is the first rule that matched, 'connector' for a connector hit. */
function toolIntent(text, { connectors = 0 } = {}) {
  const t = String(text || '').slice(0, 2000);
  const terminal = TERMINAL_RE.test(t);
  const hit = RULES.find(([, re]) => re.test(t));
  const reason = hit ? hit[0] : (connectors > 0 ? 'connector' : null);
  return { needs: Boolean(reason), terminal, reason };
}

const wantsTerminal = (text) => TERMINAL_RE.test(String(text || '').slice(0, 2000));

/** A tool turn runs on the 26B, except in voice while the 26B is cold. */
function useMainForTools({ needs = false, voice = false, mainLoaded = false } = {}) {
  return Boolean(needs) && (!voice || Boolean(mainLoaded));
}

const TOOL_HINT = 'Если для ответа нужен инструмент — сразу вызови его (tool call). Не объясняй, как сделать это вручную, и не говори, что нет доступа.';
const TERMINAL_HINT = 'Просят консоль / терминал / PowerShell: вызови terminal_run с командой PowerShell (например Get-ChildItem -Force -LiteralPath \'D:\\Capri\'). Для просмотра папок не используй pc_tool_run и Kensaku. Называй только те файлы, что вернул инструмент, ничего не придумывай.';

/** The system lines for this turn (empty string when no tool is needed). */
function toolHints(intent) {
  if (!intent?.needs) return '';
  return [TOOL_HINT, intent.terminal ? TERMINAL_HINT : ''].filter(Boolean).join('\n');
}

module.exports = { toolIntent, wantsTerminal, useMainForTools, toolHints, TOOL_HINT, TERMINAL_HINT };
