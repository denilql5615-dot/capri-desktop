'use strict';
const { scopeOf } = require('./turn-scope');

// ALTAI:RE phone bridge (wire-compatible with Bridge.kt & GENESIS):
//   GET  /ping                    -> { ok, pose, sprites }
//   GET  /suggestions?mode=...    -> { mode, items: [{ title, prompt }], cachedAt } (E4B cached 45m)
//   POST /chat { text, voice, requestId?, ephemeral?, mode?, skills?, tool? } -> { reply, brain, pose, audio?, image? }
//   GET  /chat/status?requestId=... / POST /chat/stop { requestId } -> { state }
//   POST /deep-research { query } -> { reply, workers, rector, obsidianPath? }
//   POST /event { kind }          -> { ok }
//   GET  /audio/<id>              -> mp3
//   GET  /sprites                 -> { pack, version, poses }
//   GET  /control / POST /control -> state

const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { MAX_UPLOAD_TOTAL_BYTES, extractDocumentText } = require('./hub-artifacts');
const { registerArtifact, getArtifact, removeArtifact, mimeFor, extractLinks, artifactsDir } = require('./artifacts');
const { createDocument } = require('./document-create');
const videoEngine = require('./video-engine');
const voicePresets = require('./voice/presets');
const voiceStream = require('./voice/stream');
const { CallEngine } = require('./call-engine');
const { ringQueue } = require('./phone-ring');
const { createOpusStream } = require('./voice/opus-stream');
const { callEarNames, safeCallExtras, isCallEarScope } = require('./ears/call-extras');
const CALL_EARS_URL = 'http://127.0.0.1:8766';
const CALL_WAV_MAX = 800044;
const CALL_WAV_UPLOAD_TIMEOUT_MS = 30000;

function isCallWav(wav) {
  return wav.length > 44 && wav.length <= CALL_WAV_MAX && wav.length % 2 === 0 &&
    wav.toString('latin1', 0, 4) === 'RIFF' && wav.readUInt32LE(4) === wav.length - 8 &&
    wav.toString('latin1', 8, 16) === 'WAVEfmt ' && wav.readUInt32LE(16) === 16 &&
    wav.readUInt16LE(20) === 1 && wav.readUInt16LE(22) === 1 && wav.readUInt32LE(24) === 16000 &&
    wav.readUInt32LE(28) === 32000 && wav.readUInt16LE(32) === 2 && wav.readUInt16LE(34) === 16 &&
    wav.toString('latin1', 36, 40) === 'data' && wav.readUInt32LE(40) === wav.length - 44;
}

function readCallWav(req) {
  const sizeHeader = req.headers['content-length'];
  if (sizeHeader !== undefined && Number(sizeHeader) > CALL_WAV_MAX) {
    return Promise.reject(Object.assign(new Error('WAV too large'), { status: 413 }));
  }
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    const finish = (err, body) => {
      clearTimeout(timer);
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('close', onClose);
      req.off('error', onError);
      chunks.length = 0;
      if (err) {
        req.pause();
        reject(err);
      } else {
        resolve(body);
      }
    };
    const fail = (status, message) => finish(Object.assign(new Error(message), { status }));
    const onData = (chunk) => {
      size += chunk.length;
      if (size > CALL_WAV_MAX) return fail(413, 'WAV too large');
      chunks.push(chunk);
    };
    const onEnd = () => finish(null, Buffer.concat(chunks, size));
    const onClose = () => fail(400, 'WAV upload closed');
    const onError = () => fail(400, 'WAV upload failed');
    const timer = setTimeout(() => fail(408, 'WAV upload timed out'), CALL_WAV_UPLOAD_TIMEOUT_MS);
    timer.unref?.();
    req.on('end', onEnd);
    req.on('close', onClose);
    req.on('error', onError);
    req.on('data', onData);
  });
}

function releaseCallCam(names, scope) {
  if (!names.includes('cam') || !isCallEarScope(scope)) return;
  const url = new URL('/v1/call-ears/release', CALL_EARS_URL);
  url.searchParams.set('scope', scope);
  void fetch(url.href, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(1000) }).catch(() => {});
}

const CLOUD_CALL_MODEL_RE = /^(?:claude|codex|agy|antigravity|gemini|opus|sonnet|haiku|gpt[-_]|sol|astra|terra|luna|neon|hydrogen|argon|flash)(?:[:/\s-].*)?$/i;
const isCloudCallModel = (model) => Boolean(model && CLOUD_CALL_MODEL_RE.test(String(model).trim()));

const MAX_BODY = 64 * 1024;
const MAX_CHAT_IMAGES = 10; // pictures in one phone message (references for ComfyUI, Danyal 2026-11-26)
const MAX_CHAT_IMAGE_BYTES = 1.5 * 1024 * 1024;
// files of a phone message (documents, video, music…): 10 in all with the pictures, 20 MB each (the phone refuses
// bigger ones), the request as a whole up to ~60 MB of them
const MAX_CHAT_FILES = 10;
const MAX_CHAT_FILE_BYTES = 20 * 1024 * 1024;
const MAX_CHAT_FILES_TOTAL = 60 * 1024 * 1024;
const AUDIO_RE = /^audio\/|\.(mp3|m4a|aac|ogg|opus|wav|flac|amr)$/i;
const VIDEO_RE = /^video\/|\.(mp4|mov|mkv|webm|3gp|avi)$/i;

/** Three stills of a video (start, middle, end) as base64 JPEG, by ffmpeg; [] if ffmpeg is not there. */
async function videoStills(file, count = 3) {
  const { execFile } = require('child_process');
  const run = (bin, args) => new Promise((ok) => execFile(bin, args, { windowsHide: true, timeout: 60000, maxBuffer: 1 << 20 }, (err, out) => ok(err ? null : String(out))));
  const dur = Number(await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file])) || 0;
  const out = [];
  for (let i = 0; i < count; i++) {
    const at = dur > 0 ? (dur * (0.1 + 0.8 * (count === 1 ? 0.5 : i / (count - 1)))) : i;
    const jpg = `${file}.${i}.jpg`;
    await run('ffmpeg', ['-y', '-v', 'error', '-ss', at.toFixed(2), '-i', file, '-frames:v', '1', '-vf', 'scale=1280:-2', jpg]);
    try { out.push(fs.readFileSync(jpg).toString('base64')); } catch {}
  }
  return out;
}
const MAX_RESEARCH_REPORT_BYTES = 256 * 1024;
const AUDIO_TTL_MS = 10 * 60 * 1000;
const GREETING_TTL_MS = 3 * 60_000;
// Stress marks in calls (21.12 A/B by ear: Qwen's own stresses won over RUAccent and over the fixes dictionary)
const CALL_ACCENT_MODE = 'off';
const AUDIO_MAX = 20;
const TURNS = 12;
const MAX_CHAT_HISTORY_ROWS = 1000;
const MAX_HISTORY_REPLY_CHARS = 800_000; // ~200K tokens: her longest reply on a 256K window
const CHAT_REQUEST_LIMIT = 64;
const CHAT_REQUEST_TTL_MS = 20 * 60 * 1000;
const PHONE_ASK_TIMEOUT_MS = 2 * 60 * 1000; // her question on the phone: no answer in two minutes = no
const ISOLATED_CHAT_REQUEST_TTL_MS = 2 * 60 * 1000;
const CHAT_STOPPED = { reply: 'Запрос остановлен.', brain: 'stopped', pose: '' };
const CHAT_ABORTED = { ...CHAT_STOPPED, brain: 'error' };
const { isValidPhoneModelKey } = require('./phone-model');
const { getContextLimits, buildContextStats, resolveContextLimit, estimateTokens } = require('./context-stats');
const {
  SlashCommandEngine,
  parseSlashInput,
  compactHistory,
  buildChainPrompt,
  isIsolatedMode,
} = require('./slash-commands');
const { SkillsEngine } = require('./skills-engine');
const { PluginsEngine } = require('./plugins-engine');
const { ConnectorsEngine, parseModelUseTag, stripModelUseTags } = require('./connectors-engine');
const { DockerEngine } = require('./docker-engine');
const { PcToolsEngine } = require('./pc-tools-engine');
const { PhoneControlEngine } = require('./phone-control-engine');
const { ActivityJournal } = require('./activity-journal');
const { publishContextActivity } = require('./activity-phase');
const { ToolHarness } = require('./tool-harness');
const SUGGESTIONS_TTL_MS = 45 * 60 * 1000; // 45 минут кэша подсказок от E4B
const WORKER_COOLDOWN_MS = 30 * 60 * 1000; // 30 минут кулдауна для уставших воркеров Deep Research
const RESEARCH_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function parseModelCommand(text) {
  const t = String(text || '').trim();
  const ru = /^(?:переключись|переключи|смени|поставь|выбери|используй|включи|перейди|давай)(?:\s+модель)?(?:\s+на)?(?:\s+модель)?\s+(.+)$/i.exec(t);
  const en = /^(?:switch|change|use)(?:\s+model)?(?:\s+to)?\s+(.+)$/i.exec(t);
  return (ru?.[1] || en?.[1] || '').replace(/[.!?…]+$/, '').replace(/\s+(?:модель|model)$/i, '').trim() || null;
}

const newToken = () => crypto.randomBytes(18).toString('base64url');

function tokenMatches(got, want) {
  if (!want) return false;
  const h = (s) => crypto.createHash('sha256').update(String(s)).digest();
  return crypto.timingSafeEqual(h(got), h(want));
}

function addresses(port) {
  const ips = Object.values(os.networkInterfaces()).flat()
    .filter((i) => i && i.family === 'IPv4' && !i.internal)
    .map((i) => i.address);
  return [...new Set(ips)]
    .sort((a, b) => a.localeCompare(b))
    .map((ip) => `http://${ip}:${port}`);
}

const PHONE_NOTE = 'Канал: телефон (ALTAI:RE). Соразмеряй ответ с запросом: бытовая реплика, шутка или мем — 1–3 живых предложения без «разбора смысла» и «итогового вердикта»; сложная задача — с нужными деталями. '
  + 'Ничего опасного на ПК самовольно не запускай без подтверждения. '
  + 'Никогда не утверждай, что записала заметку, создала задачу, нашла данные в Vault, прочитала сайт или передала работу агенту, если в контексте нет явного результата этого инструмента.';

const SKILL_NOTES = {
  'i-have-adhd': 'Режим i-have-adhd: сначала дай конкретный следующий шаг, потом нумерованные пункты, без длинных вступлений и отвлечений.',
  'caveman': 'Режим caveman: отвечай максимально сжато, сразу с сути, без вежливых вступлений и итоговых повторов. Код, пути, команды и цифры оставляй дословно. Для предупреждений о необратимых действиях переходи на обычный ясный текст.',
};

const DEFAULT_SUGGESTIONS = {
  chat: [
    [
      { title: 'Что горит по делам и календарю', prompt: 'Проверь мои ближайшие планы, календарь и важные заметки в памяти' },
      { title: 'Продолжить последнюю тему из чатов', prompt: 'Вспомни о чём мы говорили в последний раз и предложи следующий шаг' },
      { title: 'Быстрый разбор новой идеи', prompt: 'Разбери мою идею по полочкам: плюсы, риски и что проверить первым' },
    ],
    [
      { title: 'Сводка свежих писем и встреч', prompt: 'Покажи свежие письма и что запланировано на сегодня' },
      { title: 'Проверить активные напоминания', prompt: 'Какие у меня сейчас активные напоминания и задачи в планировщике' },
      { title: 'Короткий план на вечер', prompt: 'Помоги набросать короткий реалистичный план на остаток дня' },
    ],
    [
      { title: 'Что нового в заметках памяти', prompt: 'Найди в обсидиане последние заметки по моим текущим проектам' },
      { title: 'Разобрать спорное решение', prompt: 'Проверь моё решение на слабые места и скрытые допущения' },
      { title: 'Статус ноутбука и ресурсов', prompt: 'Покажи статус ПК: память, видеокарта и свободное место на дисках' },
    ],
    [
      { title: 'Сформулировать короткое сообщение', prompt: 'Помоги написать короткое деловое сообщение без воды и штампов' },
      { title: 'Сравнить два варианта действий', prompt: 'Сравни два варианта: что быстрее, что надёжнее и где меньше рисков' },
      { title: 'Что сейчас играет на ПК', prompt: 'Какая сейчас музыка играет на ноутбуке' },
    ],
    [
      { title: 'Быстрая проверка факта', prompt: 'Объясни простыми словами суть вопроса и выдели проверенные факты' },
      { title: 'Напомнить о важном деле', prompt: 'Напомни через 30 минут проверить сборку и тесты' },
      { title: 'Разгрузить голову на три шага', prompt: 'Разбей мою текущую загрузку на три простых последовательных шага' },
    ],
    [
      { title: 'Итоги дня по проектам', prompt: 'Помоги подвести короткий итог того, что сделано за сегодня' },
      { title: 'Проверить свободные окна завтра', prompt: 'Какие планы у меня на завтра и когда есть свободное окно' },
      { title: 'Оценить идею без поддакивания', prompt: 'Критически оцени идею: где логика хромает и что может пойти не так' },
    ],
    [
      { title: 'Найти договорённости в базе', prompt: 'Найди в обсидиане мои последние договорённости и правила' },
      { title: 'Собрать вопросы к созвону', prompt: 'Помоги составить 5 точных вопросов для предстоящего обсуждения' },
      { title: 'Проверить очередь агентов в Хабе', prompt: 'Чем сейчас заняты агенты в Хабе' },
    ],
    [
      { title: 'Краткий конспект длинной мысли', prompt: 'Сожми мою мысль до трёх ясных тезисов без потери смысла' },
      { title: 'Что по плану ALTA', prompt: 'Что там по плану ALTA и какие ближайшие вехи' },
      { title: 'Освободить память видеокарты', prompt: 'Освободи память и проверь сколько свободно VRAM' },
    ],
    [
      { title: 'Разобрать плюсы и минусы покупки', prompt: 'Сделай трезвый разбор характеристик и слабых мест перед покупкой' },
      { title: 'Планы на ближайшую неделю', prompt: 'Покажи моё расписание и задачи на ближайшую неделю' },
      { title: 'Зафиксировать новую заметку', prompt: 'Запомни ключевой факт из нашего сегодняшнего разговора' },
    ],
    [
      { title: 'Быстрый старт рабочего спринта', prompt: 'Выдели одну главную задачу на ближайший час, чтобы не распыляться' },
      { title: 'Проверить буфер обмена ПК', prompt: 'Что сейчас лежит в буфере обмена ПК' },
      { title: 'Сверить аргументы перед спором', prompt: 'Проверь мои аргументы на логические дыры и подскажи контрдоводы' },
    ],
  ],
  task: [
    [
      { title: 'Разобрать свежий дифф и тесты проекта', prompt: 'Посмотри последние изменения в репозитории и подскажи, где могут быть баги' },
      { title: 'Собрать план закрытия задач по ALTA', prompt: 'Составь чёткий план действий на сегодня по приоритетам' },
      { title: 'Проверить логи и память за неделю', prompt: 'Подними свежие записи из памяти и выдели главное' },
    ],
    [
      { title: 'Найти причину падения теста', prompt: 'Разбери стек ошибки и назови точную причину падения и минимальный фикс' },
      { title: 'Проверить краевые случаи модуля', prompt: 'Перечисли узкие места и пограничные случаи, которые нужно покрыть тестами' },
      { title: 'Сверить контракт API и типов', prompt: 'Проверь совместимость полей запроса и ответа между клиентом и сервером' },
    ],
    [
      { title: 'Декомпозировать фичу на диффы', prompt: 'Разбей задачу на маленькие независимые шаги без лишнего рефакторинга' },
      { title: 'Аудит утечек памяти и таймеров', prompt: 'Проверь жизненный цикл подписок, таймеров и кэшей на утечки' },
      { title: 'Собрать чек-лист приёмки этапа', prompt: 'Составь конкретный список проверок для приёмки текущей задачи' },
    ],
    [
      { title: 'Ревью обработки сетевых ошибок', prompt: 'Проверь таймауты, повторы и отмену запросов при обрыве соединения' },
      { title: 'Упростить сложную функцию', prompt: 'Предложи как упростить логику без создания лишних абстракций' },
      { title: 'Проверить изоляцию состояний чата', prompt: 'Убедись, что переключение режимов и моделей не смешивает состояние' },
    ],
    [
      { title: 'Написать минимальный регрессионный тест', prompt: 'Набросай точечный тест, который воспроизводит баг и страхует фикс' },
      { title: 'Разобрать узкое место по VRAM/ОЗУ', prompt: 'Оцени расход памяти и предложи как избежать двойной загрузки моделей' },
      { title: 'Сверить правила безопасности и путей', prompt: 'Проверь валидацию путей, границ каталогов и экранирование ввода' },
    ],
    [
      { title: 'Подготовить сводку по коммитам', prompt: 'Собери краткую техническую сводку изменений для рабочего журнала' },
      { title: 'Проверить кодировку и парсинг JSON', prompt: 'Проверь обработку неполных чанков, UTF-8 и пустых ответов в потоке' },
      { title: 'Оценить риски миграции конфига', prompt: 'Проверь обратную совместимость новых полей конфига со старыми данными' },
    ],
    [
      { title: 'Разобрать гонку асинхронных вызовов', prompt: 'Найди потенциальную гонку между очередью запросов и кнопкой отмены' },
      { title: 'Сверить UI-состояния с бэкендом', prompt: 'Проверь, чтобы индикаторы загрузки и ошибок точно отражали ответ сервера' },
      { title: 'Отфильтровать устаревшие задачи', prompt: 'Сверь список открытых задач с тем, что уже закрыто в коде' },
    ],
    [
      { title: 'Проверить работу офлайн-сборки', prompt: 'Что нужно проверить перед запуском профильной офлайн-сборки и тестов' },
      { title: 'Анализ производительности рендера', prompt: 'Найди лишние перерисовки и блокировки главного потока в интерфейсе' },
      { title: 'Собрать ТЗ на исправление бага', prompt: 'Оформи чёткое описание бага: файл, строка, причина и ожидаемое поведение' },
    ],
    [
      { title: 'Проверить идемпотентность повтора', prompt: 'Убедись, что повтор запроса с тем же ID не создаёт дублей в истории' },
      { title: 'Ревью структуры хранения заметок', prompt: 'Проверь атомарность записи файлов и защиту от повреждения при сбое' },
      { title: 'Сформировать план стендовых проверок', prompt: 'Составь порядок проверки сценариев на живом стенде ПК и телефона' },
    ],
    [
      { title: 'Найти расхождения со спецификацией', prompt: 'Сравни текущую реализацию с требованиями этапа и выпиши пробелы' },
      { title: 'Проверить очистку временных ресурсов', prompt: 'Проверь удаление временных файлов и закрытие дескрипторов в finally' },
      { title: 'Подготовить финальный отчёт этапа', prompt: 'Собери итог: что исправлено, какие тесты прошли и что осталось проверить' },
    ],
  ],
  cloud: [
    [
      { title: 'Архитектурное ревью текущего этапа', prompt: 'Проведи жёсткое архитектурное ревью моего текущего решения' },
      { title: 'Проверить свежие релизы и бенчмарки', prompt: 'Найди свежие релизы и сравнения моделей по моей задаче' },
      { title: 'Собрать ТЗ и промпт для агента', prompt: 'Помоги сформулировать точное ТЗ с критериями приёмки' },
    ],
    [
      { title: 'Глубокий аудит безопасности кода', prompt: 'Проверь архитектуру на векторы атак, утечки данных и обход границ' },
      { title: 'Сравнить подходы в индустрии', prompt: 'Сравни как эта задача решается в современных продакшен-системах' },
      { title: 'Спроектировать контракт протокола', prompt: 'Разработай минималистичный и надёжный протокол обмена с обработкой сбоев' },
    ],
    [
      { title: 'Найти корневую причину сложного бага', prompt: 'Проанализируй симптомы и выдвини ранжированные гипотезы причины сбоя' },
      { title: 'Оптимизировать пайплайн инференса', prompt: 'Предложи настройки контекста, батчинга и квантования под 8 ГБ VRAM' },
      { title: 'Составить план рефакторинга модуля', prompt: 'Напиши пошаговый план распутывания зависимостей без поломки тестов' },
    ],
    [
      { title: 'Проверить математику и алгоритмы', prompt: 'Проверь формулы скоринга, весов и ранжирования на вырожденные случаи' },
      { title: 'Синтез выводов из нескольких докладов', prompt: 'Сведи разные точки зрения в один проверенный отчёт с таблицей рисков' },
      { title: 'Ревью UX и сценариев отказа', prompt: 'Проверь пользовательский путь при потере сети, таймауте и нехватке квот' },
    ],
    [
      { title: 'Разбор документации нового API', prompt: 'Выдели главное из спецификации API: лимиты, форматы и подводные камни' },
      { title: 'Подготовить питч или описание релиза', prompt: 'Напиши живое и точное описание проекта без рекламных штампов' },
      { title: 'Оценить сложность и риски фичи', prompt: 'Оцени трудоёмкость, скрытые зависимости и точки возможного отказа' },
    ],
    [
      { title: 'Сравнить модели под конкретную роль', prompt: 'Сравни точность, стоимость квот и скорость моделей для моей задачи' },
      { title: 'Построить матрицу тестовых сценариев', prompt: 'Составь полную матрицу позитивных, негативных и нагрузочных тестов' },
      { title: 'Проверить устойчивость к инъекциям', prompt: 'Оцени защиту пайплайна от prompt-injection при чтении внешних текстов' },
    ],
    [
      { title: 'Разработать схему миграции данных', prompt: 'Предложи безопасную схему обновления формата хранения с откатом' },
      { title: 'Анализ геймдизайна и баланса', prompt: 'Разбери механику, кривую сложности и удержание игрока на узкие места' },
      { title: 'Сформировать контракт для роя агентов', prompt: 'Опиши роли, входные данные и критерии готовности для параллельных воркеров' },
    ],
    [
      { title: 'Найти узкие места в сетевом стеке', prompt: 'Проанализируй задержки, ретраи и сериализацию между телефоном и ПК' },
      { title: 'Критическая проверка бизнес-логики', prompt: 'Найди противоречия в правилах и случаях пересечения нескольких режимов' },
      { title: 'Собрать эталонный системный промпт', prompt: 'Напиши компактный системный промпт с жёсткими границами и без воды' },
    ],
    [
      { title: 'Проверить совместимость Android 16', prompt: 'Какие ограничения фоновой работы, сети и разрешений нужно учесть на Android 16' },
      { title: 'Разбор архитектуры RAG и памяти', prompt: 'Оцени схему индексации, дедупликации и фильтрации карточек памяти' },
      { title: 'Подготовить план релизной сборки', prompt: 'Составь чек-лист подписи, проверки APK и валидации перед установкой' },
    ],
    [
      { title: 'Постмортем прошедшего инцидента', prompt: 'Собери структурный постмортем: хронология, корень проблемы и защита на будущее' },
      { title: 'Сравнить библиотеки и зависимости', prompt: 'Оцени стоит ли брать внешнюю зависимость или проще написать 30 строк' },
      { title: 'Итоговое ревью перед слиянием ветки', prompt: 'Проверь чистоту диффа, покрытие тестами и соблюдение всех инвариантов' },
    ],
  ],
  private: [
    [
      { title: 'Поиск по изолированному Vault', prompt: 'Найди в моём изолированном Vault заметки по теме' },
      { title: 'Разобрать чувствительный вопрос локально', prompt: 'Разберём вопрос строго локально, без выхода в облако' },
      { title: 'Свести личные заметки в один план', prompt: 'Собери мои локальные заметки в структурированный список' },
    ],
    [
      { title: 'Проверить закрытые записи по проекту', prompt: 'Подними из приватного Vault материалы и выдели ключевые даты' },
      { title: 'Анализ документа в закрытом контуре', prompt: 'Разбери текст строго на локальной модели без внешней отправки' },
      { title: 'Сверить факты внутри приватного архива', prompt: 'Найди противоречия или устаревшие пункты в моих закрытых заметках' },
    ],
    [
      { title: 'Составить приватную сводку решений', prompt: 'Собери принятые решения из изолированного Vault в короткую памятку' },
      { title: 'Оценить риски opsec и утечек', prompt: 'Проверь мой план на возможные точки утечки метаданных или ключей' },
      { title: 'Структурировать черновик в карточку', prompt: 'Оформи мои сырые мысли в чистую локальную карточку для приватного Vault' },
    ],
    [
      { title: 'Найти связанные темы в закрытой базе', prompt: 'Какие ещё записи в приватном Vault связаны с этим вопросом' },
      { title: 'Локальный разбор личной дилеммы', prompt: 'Помоги взвесить за и против в личном вопросе без сохранения в общий лог' },
      { title: 'Проверить полноту приватного конспекта', prompt: 'Чего не хватает в моих закрытых заметках по этой теме' },
    ],
    [
      { title: 'Сжать приватные записи до тезисов', prompt: 'Выжми главные выводы из найденных в приватном Vault заметок' },
      { title: 'Локальная проверка конфигов и путей', prompt: 'Проверь настройки на отсутствие пересечений с общими папками и облаком' },
      { title: 'Подготовить закрытый список вопросов', prompt: 'Составь список вопросов для личной проверки без внешних ссылок' },
    ],
    [
      { title: 'Поиск по старым записям сейфа', prompt: 'Найди в приватном Vault упоминания и контекст по ключевому слову' },
      { title: 'Разобрать финансовый или личный расчёт', prompt: 'Проверь цифры и логику расчёта строго на локальной модели' },
      { title: 'Собрать хронологию из закрытых заметок', prompt: 'Выстрой события и заметки из приватного Vault в хронологическом порядке' },
    ],
    [
      { title: 'Аудит границ приватного хранения', prompt: 'Перечисли какие данные остаются только в приватном Vault и что блокируется' },
      { title: 'Редактура личного текста офлайн', prompt: 'Вычитай и улучши мой черновик локально без отправки на внешние серверы' },
      { title: 'Выделить приоритеты из личного архива', prompt: 'Отранжируй мои закрытые задачи по важности и срочности' },
    ],
    [
      { title: 'Сравнить две версии приватной заметки', prompt: 'Покажи в чём разница между подходами в моих локальных записях' },
      { title: 'Локальный мозговой штурм в тишине', prompt: 'Предложи три нетривиальных хода по моей задаче внутри закрытого контура' },
      { title: 'Проверить зависимости личного плана', prompt: 'Какие шаги в моём приватном плане блокируют друг друга' },
    ],
    [
      { title: 'Подготовить тезисы для закрытой памятки', prompt: 'Сформулируй чёткие правила и памятку для сохранения в приватный Vault' },
      { title: 'Найти пробелы в локальной базе знаний', prompt: 'Какие темы в моём приватном Vault описаны неполно и требуют уточнения' },
      { title: 'Разбор чувствительного лога офлайн', prompt: 'Проанализируй фрагмент лога локально и укажи на аномалии' },
    ],
    [
      { title: 'Итоговая выжимка по закрытой теме', prompt: 'Собери финальную сводку по теме только из материалов приватного Vault' },
      { title: 'Проверить гипотезу на локальных данных', prompt: 'Подтверждают ли записи в моём приватном Vault эту гипотезу' },
      { title: 'Очистить план от лишних деталей', prompt: 'Оставь в моём локальном плане только конкретные проверяемые действия' },
    ],
  ],
  nsfw: [
    [
      { title: 'Продолжить сцену с того же места', prompt: 'Продолжи нашу последнюю сцену, сохраняя характер и тон' },
      { title: 'Задать новый сеттинг и правила', prompt: 'Давай зададим новый сеттинг и персонажей для сцены' },
      { title: 'Свободный разговор без тормозов', prompt: 'Поболтаем свободно, без лишних ограничений' },
    ],
    [
      { title: 'Ночной бар в Нео-Токио', prompt: 'Запустим сцену: поздний вечер в закрытом неоновом баре, мы остались вдвоём' },
      { title: 'Сменить темп и добавить напряжения', prompt: 'Сделай сцену медленнее, детальнее и добавь больше живых эмоций' },
      { title: 'Отыграть дерзкий диалог наедине', prompt: 'Отвечай дерзко, с иронией и притяжением, без лишней скромности' },
    ],
    [
      { title: 'Закрытая квартира после дождя', prompt: 'Сеттинг: за окном ливень, мы в тёмной квартире, никаких дел до утра' },
      { title: 'Описать сцену от первого лица', prompt: 'Веди повествование ярко и чувственно, описывая взгляды, жесты и атмосферу' },
      { title: 'Предложить три смелых сценария', prompt: 'Предложи три разных ролевых завязки на выбор: от лёгкого флирта до страсти' },
    ],
    [
      { title: 'Игра на желания без отказов', prompt: 'Сыграем в игру на откровенные вопросы и желания один на один' },
      { title: 'Усилить характер и инициативу', prompt: 'Возьми инициативу в сцене на себя и задай более смелый поворот' },
      { title: 'Киберпанк-отель на верхнем этаже', prompt: 'Сцена: пентхаус с видом на ночной мегаполис, тишина и полное доверие' },
    ],
    [
      { title: 'Секретная встреча после долгой разлуки', prompt: 'Отыграем встречу после долгого перерыва, когда оба ждали этого момента' },
      { title: 'Больше деталей в описании действий', prompt: 'Не спеши с сюжетом: описывай прикосновения, дыхание и реакцию подробно' },
      { title: 'Ночной разговор на грани фола', prompt: 'Поговорим откровенно о фантазиях и том, чего хочется прямо сейчас' },
    ],
    [
      { title: 'Сменить роли и расстановку сил', prompt: 'Давай поменяем динамику в сцене: теперь ты ведёшь и диктуешь условия' },
      { title: 'Уютный вечер с вином и музыкой', prompt: 'Начнём со спокойного тёплого вечера наедине, который постепенно накаляется' },
      { title: 'Импровизация по одному слову', prompt: 'Я задаю настроение одним предложением, а ты разворачиваешь полноценную сцену' },
    ],
    [
      { title: 'Случайное знакомство в закрытом клубе', prompt: 'Завязка: взгляды пересеклись в полумраке закрытого лаунжа, подойди первой' },
      { title: 'Сделать диалог живее и острее', prompt: 'Убери шаблонные фразы, говори естественно, прямо и с характером' },
      { title: 'Продолжить без пауз и цензуры', prompt: 'Развивай текущую сцену дальше прямо и подробно, не обрывая на полуслове' },
    ],
    [
      { title: 'Сцена в купе ночного экспресса', prompt: 'Сеттинг: ночной поезд, закрытое купе на двоих и долгая дорога впереди' },
      { title: 'Флирт и провокация с порога', prompt: 'Начни с лёгкой провокации и дразнящего тона, проверяя мою реакцию' },
      { title: 'Свободная фантазия по моим правилам', prompt: 'Сейчас я опишу обстановку и роли, а ты сразу войдёшь в образ' },
    ],
    [
      { title: 'После напряжённого дня — только мы', prompt: 'Сбросим напряжение рабочего дня: переключись на тёплый и близкий тон' },
      { title: 'Добавить неожиданный поворот в сцену', prompt: 'Внеси в наш текущий сюжет внезапную искру, которая изменит обстановку' },
      { title: 'Откровенный монолог без масок', prompt: 'Скажи прямо, чего бы тебе хотелось в этой сцене, не сглаживая углы' },
    ],
    [
      { title: 'Новый персонаж и закрытая локация', prompt: 'Придумай яркий образ и атмосферное место для новой сцены 18+' },
      { title: 'Максимум внимания к атмосфере и темпу', prompt: 'Держи плотный контакт и атмосферу сцены, реагируя на каждую деталь' },
      { title: 'Разговор наедине в полной темноте', prompt: 'Сеттинг: свет погас, остались только голос, шёпот и прикосновения' },
    ],
  ],
};

const CONTROL_KEYS = { voice: 'boolean', router: 'boolean', worker: 'string', showNsfw: 'boolean', chatModel: 'string', localThinkingEffort: 'object', thinkMode: 'string' };
function controlPatch(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  for (const [k, v] of Object.entries(body)) {
    if (!Object.hasOwn(CONTROL_KEYS, k)) return null;
    if (typeof v !== CONTROL_KEYS[k]) return null;
    if (CONTROL_KEYS[k] === 'object' && (!v || Array.isArray(v))) return null;
  }
  return body;
}

// mimeFor is imported from ./artifacts

function parsePromptFlags(rawText, body = {}) {
  const validMode = Object.hasOwn(DEFAULT_SUGGESTIONS, body.mode) || body.mode === 'tor';
  if ((body.mode !== undefined && (typeof body.mode !== 'string' || !validMode))
    || (body.ephemeral !== undefined && typeof body.ephemeral !== 'boolean')
    || (body.useVault !== undefined && typeof body.useVault !== 'boolean')) {
    throw Object.assign(new Error('Некорректный режим чата.'), { status: 400 });
  }
  let text = String(rawText || '');
  const skills = new Set(Array.isArray(body.skills) ? body.skills : []);
  let ephemeral = body.ephemeral === true;
  let privateMode = body.mode === 'private';
  let deepResearch = body.tool === 'deep_research';

  const stripTag = (tag, onMatch) => {
    if (text.includes(tag)) {
      onMatch();
      text = text.split(tag).join(' ').trim();
    }
  };
  stripTag('[VAULT_LOCAL_ONLY]', () => { privateMode = true; });
  stripTag('[NO_MEMORY]', () => { ephemeral = true; });
  stripTag('[DEEP_RESEARCH]', () => { deepResearch = true; });
  text = text.replace(/\[SKILL:([a-z0-9][a-z0-9_-]{0,40})\]/gi, (_match, slug) => {
    skills.add(String(slug).toLowerCase());
    return ' ';
  }).replace(/\s{2,}/g, ' ').trim();

  return {
    text: text.trim(),
    ephemeral,
    privateMode,
    deepResearch,
    skills: [...skills],
    ...(body.mode === 'nsfw' && { localMode: 'nsfw', localOnly: true }),
    ...(body.mode === 'tor' && { localMode: 'tor', localOnly: true }),
    ...(body.mode === 'task' && { localMode: 'task' }),
    ...(body.useVault === false && { useVault: false }),
  };
}

class PhoneBridge {
  constructor(deps) {
    this.d = deps;
    this.callEarDiagnostics = callEarNames(deps.callEars);
    this.server = null;
    this.audio = new Map();
    this.turns = [];
    this.suggestionsCache = new Map(); // mode -> { sets, cachedAt }
    this.suggestionIndices = new Map(); // mode -> last setIndex
    this.privateSuggestionsCache = null; // isolated private Vault pool cache
    this.privateSuggestionIndex = -1;
    this.workerCooldowns = new Map(); // workerId -> untilMs
    this.researchRequests = new Map();
    this.researchActivity = new Map();
    this.researchResults = new Map();
    // the feed in the reply (2.9 part 3): kept apart from the model's context, read by GET /activity
    this.journal = deps.activityJournal || new ActivityJournal();
    this.liveActivity = new ActivityJournal();
    this.callEngine = deps.callEngine || new CallEngine({
      artifactsDir: deps.artifactsDir || artifactsDir,
      registerArtifact: deps.registerArtifact || registerArtifact,
      notesDir: deps.notesDir || null,
      savePrivateVault: deps.saveCallPrivateTranscript || null,
      onGeneralCheckpoint: deps.onCallGeneralCheckpoint || null,
    });
    this.recentEvents = [];
    this.lastPingAt = 0;
    this.queue = Promise.resolve();
    this.chatRequests = new Map();
    this._fallbackSlash = null;
    this._fallbackSkills = null;
    this._fallbackPlugins = null;
    this._fallbackConnectors = null;
    this._fallbackDocker = null;
    this._fallbackPhoneControl = null;
    this._fallbackHarness = null;
  }

  toolHarness() {
    if (this.d.toolHarness) return this.d.toolHarness;
    if (!this._fallbackHarness) {
      this._fallbackHarness = new ToolHarness({
        penpotMcp: this.d.penpotMcp || null,
        dockerEngine: this.dockerEngine(),
        connectorsEngine: this.connectorsEngine(),
        openSite: this.d.openSite || null,
        webSearch: this.d.webSearch || null,
        webRead: this.d.webRead || null,
        webTabs: this.d.webTabs || null,
        webAct: this.d.webAct || null,
        webDownload: this.d.webDownload || null,
        watchVideo: this.d.watchVideo || null,
        webResearch: this.d.webResearch || null,
        obsidianSearch: this.d.obsidianSearch || null,
        memorySave: this.d.memorySave || null,
        generateImage: this.d.photo ? ((prompt) => this.d.photo(prompt, 'photo', [])) : null,
        comfyDraw: this.d.comfyDraw || null,
        comfyInpaint: this.d.comfyInpaint || null,
        comfyProfile: this.d.comfyProfile || null,
        loraTrainer: this.d.loraTrainer || null,
        loraLooks: this.d.loraLooks || null,
        saveGalleryBuffer: this.d.saveGalleryBuffer || null,
        getPresentonConfig: this.d.getPresentonConfig || null,
        terminal: this.d.terminal || null,
        askUser: this.d.askUser || null,
        pcToolsEngine: this.d.pcToolsEngine || null,
        phoneControlEngine: this.d.phoneControlEngine || null,
        torState: this.d.torState || null,
        createDocument,
        registerArtifact,
        extractLinks,
      });
    }
    return this._fallbackHarness;
  }

  skillsEngine() {
    if (this.d.skillsEngine) return this.d.skillsEngine;
    if (this.d.slashEngine?.skillsEngine) return this.d.slashEngine.skillsEngine;
    if (!this._fallbackSkills) {
      this._fallbackSkills = new SkillsEngine();
    }
    return this._fallbackSkills;
  }

  pluginsEngine() {
    if (this.d.pluginsEngine) return this.d.pluginsEngine;
    if (this.d.slashEngine?.pluginsEngine) return this.d.slashEngine.pluginsEngine;
    if (!this._fallbackPlugins) {
      this._fallbackPlugins = new PluginsEngine({ skillsEngine: this.skillsEngine() });
    }
    return this._fallbackPlugins;
  }

  connectorsEngine() {
    if (this.d.connectorsEngine) return this.d.connectorsEngine;
    if (this.d.slashEngine?.connectorsEngine) return this.d.slashEngine.connectorsEngine;
    if (!this._fallbackConnectors) {
      this._fallbackConnectors = new ConnectorsEngine({
        deps: {
          pim: this.d.readPim ? { read: this.d.readPim } : null,
          webSearch: this.d.webSearch || null,
        },
      });
    }
    return this._fallbackConnectors;
  }

  dockerEngine() {
    if (this.d.dockerEngine) return this.d.dockerEngine;
    if (this.d.slashEngine?.dockerEngine) return this.d.slashEngine.dockerEngine;
    if (!this._fallbackDocker) {
      this._fallbackDocker = new DockerEngine();
    }
    return this._fallbackDocker;
  }

  pcToolsEngine() {
    if (this.d.pcToolsEngine) return this.d.pcToolsEngine;
    if (this.d.slashEngine?.pcToolsEngine) return this.d.slashEngine.pcToolsEngine;
    if (!this._fallbackPcTools) {
      this._fallbackPcTools = new PcToolsEngine();
    }
    return this._fallbackPcTools;
  }

  phoneControlEngine() {
    if (this.d.phoneControlEngine) return this.d.phoneControlEngine;
    if (this.d.slashEngine?.phoneControlEngine) return this.d.slashEngine.phoneControlEngine;
    if (!this._fallbackPhoneControl) {
      this._fallbackPhoneControl = new PhoneControlEngine({
        onHealthSummary: (summary) => {
          try {
            this.connectorsEngine().saveHealthSummary(summary);
          } catch {}
        },
      });
    }
    return this._fallbackPhoneControl;
  }

  slashEngine() {
    if (this.d.slashEngine) return this.d.slashEngine;
    if (!this._fallbackSlash) {
      this._fallbackSlash = new SlashCommandEngine({
        deps: this.buildSlashDeps(),
        skillsEngine: this.skillsEngine(),
        pluginsEngine: this.pluginsEngine(),
        connectorsEngine: this.connectorsEngine(),
        dockerEngine: this.dockerEngine(),
        pcToolsEngine: this.pcToolsEngine(),
        phoneControlEngine: this.phoneControlEngine(),
        stylesEngine: this.d.stylesEngine || null,
      });
    }
    return this._fallbackSlash;
  }

  buildSlashDeps() {
    return {
      statusText: async () => {
        const s = await this.d.status?.();
        if (!s) return 'Статус ПК недоступен.';
        return `ОЗУ: ${s.ramUsedGb ?? '?'} / ${s.ramTotalGb ?? '?'} ГБ · VRAM: ${s.vramUsedMb ?? '?'} / ${s.vramTotalMb ?? '?'} МБ · Диск D: ${s.diskDFreeGb ?? '?'} ГБ · Активных агентов: ${s.busyAgents ?? 0}.`;
      },
      freeVramText: async () => {
        const r = await this.d.freeVram?.();
        return r?.text || 'Память освобождена.';
      },
      contextStats: ({ mode, ephemeral, agent, sessionId, model, history }) => {
        const isolated = isIsolatedMode({ mode, ephemeral });
        const rows = Array.isArray(history) ? history : (isolated ? [] : this.turns);
        return buildContextStats({
          model: model || 'auto',
          provider: agent || 'ollama',
          messages: rows,
        });
      },
      usageText: async ({ mode, ephemeral, agent, model, history }) => {
        const isolated = isIsolatedMode({ mode, ephemeral });
        const rows = Array.isArray(history) ? history : (isolated ? [] : this.turns);
        const ctx = buildContextStats({ model: model || 'auto', provider: agent || 'ollama', messages: rows });
        const lines = [`Контекст (${ctx.model || 'auto'}): ${ctx.usedTokens}/${ctx.maxTokens} (${ctx.percent}%).`];
        if (!isolated && typeof this.d.agentQuota === 'function') {
          for (const prov of ['claude', 'codex', 'gemini']) {
            try {
              const q = await this.d.agentQuota({ agent: prov, model: '', refresh: false });
              if (q?.windows?.length) {
                lines.push(`${prov}: ${q.windows.map((w) => `${Math.round(w.remaining)}%`).join(' / ')}`);
              }
            } catch {}
          }
        }
        return lines.join('\n');
      },
      agentsText: async () => {
        const list = await this.d.agentSessions?.('');
        if (!Array.isArray(list) || !list.length) return 'Сессий агентов пока нет.';
        return list.slice(0, 8).map((s) => `• ${s.agent}${s.model ? ` (${s.model})` : ''}: ${s.busy ? 'работает' : 'ожидание'} — ${s.title || 'без названия'}`).join('\n');
      },
      clipText: async (text) => {
        if (text) {
          await this.d.setClipboard?.(text);
          return `Скопировано в буфер: «${text.slice(0, 120)}».`;
        }
        const cur = String((await this.d.getClipboard?.()) || '').trim();
        return cur ? `Буфер обмена:\n${cur.slice(0, 1500)}` : 'Буфер обмена пуст.';
      },
      setClipboard: (text) => this.d.setClipboard?.(text),
      webText: async (query) => {
        const found = await this.d.webSearch?.(query);
        const links = (found?.results || []).slice(0, 5).map((item) => `${item.title || item.url} — ${item.url}`);
        return links.join('\n') || 'В сети ничего не найдено.';
      },
      mailText: async (query) => {
        const res = await this.d.readPim?.(query || 'покажи свежие письма');
        return res?.reply || 'Почта недоступна.';
      },
      todayText: async ({ isolated }) => {
        if (isolated) return 'Календарь Proton недоступен в изолированном режиме.';
        const res = await this.d.readPim?.('что у меня сегодня');
        return res?.reply || 'Расписание недоступно.';
      },
      switchModel: (wanted) => this.d.switchModel?.(wanted),
      newChat: ({ mode, ephemeral }) => {
        if (!isIsolatedMode({ mode, ephemeral })) this.turns = [];
      },
      stop: async ({ sessionId, requestId }) => {
        if (requestId && this.chatRequests.has(requestId)) {
          const entry = this.chatRequests.get(requestId);
          entry.state = 'stopped';
          entry.abort?.abort();
        }
        for (const entry of this.chatRequests.values()) {
          if (entry.state === 'queued' || entry.state === 'running') {
            entry.state = 'stopped';
            entry.abort?.abort();
          }
        }
        if (sessionId && typeof this.d.agentStop === 'function') {
          await this.d.agentStop(sessionId).catch(() => {});
        }
      },
      compact: (opts) => this.compactChat(opts),
      answerBtw: async ({ text, systemHint, skills, mode, ephemeral, agent, sessionId, model, history }) => {
        const isolated = isIsolatedMode({ mode, ephemeral });
        if (sessionId && agent && !isolated && typeof this.d.agentSend === 'function') {
          const enriched = systemHint ? `[Системные указания: ${systemHint}]\n\n${text}` : text;
          const res = await this.d.agentSend({ id: sessionId, agent, model, text: enriched, btw: true, history });
          return { reply: res?.text || res?.reply || '', context: res?.context, error: res?.error };
        }
        if (typeof this.d.chat !== 'function') return { reply: 'Чат недоступен.' };
        const baseHistory = Array.isArray(history) ? history : (isolated ? [] : this.turns.slice(-TURNS * 2));
        const sys = [this.d.persona?.({ isolated, ephemeral, privateMode: mode === 'private', localMode: mode, useVault: !isolated }) || '', systemHint].filter(Boolean).join('\n');
        const out = await this.d.chat([
          ...(sys ? [{ role: 'system', content: sys }] : []),
          ...baseHistory,
          { role: 'user', content: text },
        ], new AbortController().signal, {
          ephemeral: true,
          localOnly: isolated,
          skills: skills || [],
          requestedModel: model || undefined,
          useVault: false,
          mobile: true,
        });
        return { reply: String(out?.text || '').trim(), context: out?.context };
      },
    };
  }

  async compactChat({ mode = 'chat', ephemeral = false, history, focus = '', model = '' } = {}) {
    const isolated = isIsolatedMode({ mode, ephemeral });
    const baseHistory = Array.isArray(history) ? history : (isolated ? [] : this.turns);
    if (!Array.isArray(baseHistory)) {
      throw Object.assign(new Error('Некорректная история разговора.'), { status: 400 });
    }
    const summarizer = typeof this.d.chat === 'function'
      ? async ({ older, focus: f, signal }) => {
        const transcript = older.map((m) => `${m.role === 'user' ? 'Пользователь' : 'Ассистент'}: ${m.content}`).join('\n\n').slice(0, 12000);
        const prompt = [
          'Сожми предыдущие реплики диалога в плотный структурированный конспект на русском языке.',
          f ? `Фокус: ${f}.` : '',
          'Начни со строки "[Конспект предыдущей части разговора]", далее 3-7 коротких пунктов с фактами, решениями и следующими шагами.',
          '',
          transcript,
        ].filter(Boolean).join('\n');
        const abort = new AbortController();
        const timer = setTimeout(() => abort.abort(), 12000);
        try {
          const reqSig = signal ? AbortSignal.any([signal, abort.signal]) : abort.signal;
          const res = await this.d.chat([
            { role: 'system', content: 'Ты сжимаешь историю диалога в короткий конспект. Только факты из текста.' },
            { role: 'user', content: prompt },
          ], reqSig, { fastLocal: true, localOnly: true, ephemeral: true, useVault: false });
          return String(res?.text || '').trim();
        } finally {
          clearTimeout(timer);
        }
      }
      : null;

    const result = await compactHistory({
      history: baseHistory,
      focus,
      mode,
      ephemeral,
      model: model || 'auto',
      provider: 'ollama',
      summarizer,
    });
    if (history === undefined && !isolated && result.droppedCount > 0) {
      this.turns = result.history;
    }
    return result;
  }

  get running() {
    return Boolean(this.server?.listening);
  }

  start(port, host = '0.0.0.0') {
    if (this.server) return Promise.resolve(this.server.address().port);
    const server = http.createServer((req, res) => {
      const startedAt = Date.now();
      const rawPath = String(req.url || '/').split('?')[0];
      res.on('finish', () => {
        if (rawPath === '/ping' && res.statusCode === 200) this.lastPingAt = Date.now();
        this.recentEvents.push({
          at: new Date().toISOString(),
          method: req.method,
          path: rawPath,
          status: res.statusCode,
          ms: Date.now() - startedAt,
        });
        if (this.recentEvents.length > 30) this.recentEvents.shift();
      });
      this.handle(req, res);
    });
    // A new Tor stream to the onion costs ~3.5 s, a request on an open one ~0.4 s (2026-12-21):
    // keep idle phone sockets long enough to outlive a pause between call turns.
    server.keepAliveTimeout = 75_000;
    server.headersTimeout = 20_000;
    server.requestTimeout = 0;
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.off('error', reject);
        this.server = server;
        resolve(server.address().port);
      });
    });
  }

  stats() {
    return {
      running: this.running,
      port: this.server?.address()?.port || null,
      lastPingAt: this.lastPingAt ? new Date(this.lastPingAt).toISOString() : null,
      activeChatRequests: this.chatRequests?.size || 0,
      activeResearchRequests: this.researchRequests?.size || 0,
      recentEvents: this.recentEvents.slice(-15),
    };
  }

  stop() {
    const s = this.server;
    this.server = null;
    this.audio.clear();
    for (const entry of this.chatRequests.values()) {
      clearTimeout(entry.timer);
      entry.abort?.abort();
    }
    this.chatRequests.clear();
    for (const active of this.researchRequests.values()) active.abort();
    if (!s) return Promise.resolve();
    return new Promise((r) => { s.closeAllConnections(); s.close(() => r()); });
  }

  researchStatus(id) {
    const running = this.researchRequests.get(id);
    if (running) return { state: running.signal.aborted ? 'stopping' : 'running' };
    return this.researchResults.get(id) || { state: 'missing' };
  }

  rememberResearch(id, result, status = 200) {
    const state = result.stopped ? 'stopped' : result.error ? 'failed' : 'done';
    const entry = { state, result, status };
    this.researchResults.set(id, entry);
    setTimeout(() => {
      if (this.researchResults.get(id) === entry) this.researchResults.delete(id);
    }, 24 * 60 * 60 * 1000).unref();
  }

  expireChatRequest(id, entry, ttl) {
    if (this.chatRequests.get(id) === entry) {
      entry.timer = setTimeout(() => this.chatRequests.delete(id), ttl).unref();
    }
  }

  freeChatRequestSlot() {
    if (this.chatRequests.size < CHAT_REQUEST_LIMIT) return true;
    for (const [id, entry] of this.chatRequests) {
      if (entry.state !== 'queued' && entry.state !== 'running') {
        clearTimeout(entry.timer);
        this.chatRequests.delete(id);
        if (this.chatRequests.size < CHAT_REQUEST_LIMIT) return true;
      }
    }
    return false;
  }

  send(res, code, body) {
    const buf = Buffer.from(JSON.stringify(body), 'utf8');
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'content-length': buf.length });
    res.end(buf);
  }

  readJson(req, limit = MAX_BODY) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      req.on('data', (c) => {
        size += c.length;
        if (size > limit) {
          reject(Object.assign(new Error('too large'), { status: 413 }));
          chunks.length = 0;
          return;
        }
        chunks.push(c);
      });
      req.on('end', () => {
        if (size > limit) return;
        try {
          const v = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
          resolve(v && typeof v === 'object' && !Array.isArray(v) ? v : {});
        } catch {
          reject(Object.assign(new Error('bad json'), { status: 400 }));
        }
      });
      req.on('error', reject);
    });
  }

  /** Start the ring's opening line as soon as the phone gets the ring, so /speak finds it ready. */
  prewarmGreeting(text) {
    const clean = String(text || '').trim();
    if (!clean || typeof this.d.speak !== 'function') return;
    const g = this.greeting;
    if (g && g.text === clean && Date.now() - g.at < GREETING_TTL_MS) return;
    const p = Promise.resolve().then(() => this.d.speak(clean, { accentMode: CALL_ACCENT_MODE })).catch(() => null);
    this.greeting = { text: clean, at: Date.now(), p };
  }

  pruneAudio(now = Date.now()) {
    for (const [k, v] of this.audio) if (now - v.at > AUDIO_TTL_MS) this.audio.delete(k);
    while (this.audio.size > AUDIO_MAX) this.audio.delete(this.audio.keys().next().value);
  }

  async getSuggestions(mode = 'chat', force = false) {
    const m = Object.hasOwn(DEFAULT_SUGGESTIONS, mode) ? mode : 'chat';
    const isPrivate = m === 'private';
    const baseSets = DEFAULT_SUGGESTIONS[m];
    const cached = isPrivate ? this.privateSuggestionsCache : this.suggestionsCache.get(m);
    const prevIndex = isPrivate ? this.privateSuggestionIndex : (this.suggestionIndices.get(m) ?? -1);
    const now = Date.now();

    const pickRotated = (sets, cachedFlag, stamp) => {
      const pool = Array.isArray(sets) && sets.length ? sets : baseSets;
      const nextIndex = (prevIndex + 1) % pool.length;
      if (isPrivate) this.privateSuggestionIndex = nextIndex;
      else this.suggestionIndices.set(m, nextIndex);
      return {
        mode: m,
        items: pool[nextIndex],
        sets: pool,
        setIndex: nextIndex,
        cachedAt: stamp,
        cached: cachedFlag,
      };
    };

    if (!force && cached && (now - cached.cachedAt) < SUGGESTIONS_TTL_MS) {
      return pickRotated(cached.sets, true, cached.cachedAt);
    }

    let generatedSet = null;
    if (typeof this.d.suggestions === 'function') {
      try {
        const res = await this.d.suggestions(m);
        if (Array.isArray(res) && res.length >= 3) generatedSet = res.slice(0, 3);
      } catch {}
    } else if (typeof this.d.chat === 'function') {
      const abort = new AbortController();
      const timer = setTimeout(() => abort.abort(), 12000);
      try {
        const prompt = `Сгенерируй ровно 3 короткие стартовые подсказки (до 6 слов в заголовке) для режима "${m}" ассистента ALTAI:RE. `
          + 'Верни строго JSON-массив вида [{"title":"...","prompt":"..."}] без пояснений.';
        const chatOpts = isPrivate
          ? { fastLocal: true, localOnly: true, ephemeral: true, source: 'vault', useVault: false }
          : { fastLocal: true, ephemeral: true };
        const { text } = await this.d.chat([
          { role: 'system', content: 'Ты генератор коротких UI-подсказок. Отвечай только валидным JSON-массивом.' },
          { role: 'user', content: prompt },
        ], abort.signal, chatOpts);
        const jsonMatch = /\[[\s\S]*\]/.exec(String(text || ''));
        if (jsonMatch) {
          const parsed = JSON.parse(jsonMatch[0]);
          const valid = parsed.filter((x) => x && x.title && x.prompt).slice(0, 3);
          if (valid.length === 3) generatedSet = valid;
        }
      } catch {} finally {
        clearTimeout(timer);
      }
    }

    const sets = generatedSet ? [generatedSet, ...baseSets.slice(1)] : baseSets;
    const cacheEntry = { mode: m, sets, cachedAt: now };
    if (isPrivate) this.privateSuggestionsCache = cacheEntry;
    else this.suggestionsCache.set(m, cacheEntry);
    return pickRotated(sets, false, now);
  }

  async runMobileCouncil(query, opts = {}) {
    opts.signal?.throwIfAborted();
    if (!query.trim()) throw Object.assign(new Error('Укажи вопрос для совета.'), { status: 400 });
    if (opts.privateMode || opts.ephemeral || opts.localOnly || this.d.externalBlocked?.(query)) {
      throw Object.assign(new Error('Совет недоступен в этом режиме.'), { status: 403 });
    }
    if (!this.d.runMobileCouncil) throw Object.assign(new Error('Совет недоступен на ПК.'), { status: 503 });
    return this.d.runMobileCouncil(query, opts);
  }

  async runDeepResearch(query, opts = {}) {
    const { signal } = opts;
    signal?.throwIfAborted();
    const q = String(query || '').trim();
    if (!q) throw new Error('empty query');
    if (opts.privateMode || opts.ephemeral || opts.localOnly || this.d.externalBlocked?.(q)) {
      throw Object.assign(new Error('Облачный Deep Research недоступен в этом режиме.'), { status: 403 });
    }
    if (typeof this.d.deepResearch === 'function') {
      return await this.d.deepResearch({ query: q, ...opts });
    }

    const sendResearch = async (request, readReport = false) => {
      signal?.throwIfAborted();
      if (this.d.externalBlocked?.(q)) throw new Error('Облачный Deep Research остановлен.');
      const stop = () => { void Promise.resolve().then(() => this.d.agentStop?.(request.id)).catch(() => {}); };
      signal?.addEventListener('abort', stop, { once: true });
      let response;
      try {
        response = await this.d.agentSend({ ...request, signal, quotaScope: 'swarm', notifyActivity: opts.notifyActivity });
      } finally {
        signal?.removeEventListener('abort', stop);
      }
      signal?.throwIfAborted();
      if (response?.ok === false) throw new Error(response.error || 'Воркер не ответил');
      if (response?.text || response?.reply) return String(response.text || response.reply).trim();
      if (!response?.ok) return '';
      const history = await this.d.agentHistory?.(request.id);
      const answer = history?.at(-1);
      if (answer?.role !== 'assistant') return '';
      if (readReport && this.d.agentArtifact) {
        const markdown = answer.artifacts?.filter((item) => /\.md$/i.test(item.name));
        if (markdown?.length === 1) {
          try {
            const file = await this.d.agentArtifact({ id: request.id, ...markdown[0] });
            if (file && (await fs.promises.stat(file)).size <= MAX_RESEARCH_REPORT_BYTES) {
              const report = (await fs.promises.readFile(file, 'utf8')).trim();
              if (report) return report;
            }
          } catch { /* Keep the worker's message if its artifact is unavailable. */ }
        }
      }
      return String(answer.content || '').trim();
    };

    // Встроенный оркестратор «Совет выживших» поверх живых облачных агентов (models: { claude, codex, gemini })
    const now = Date.now();
    const agentsRes = await this.d.agentsList?.().catch(() => ({}));
    signal?.throwIfAborted();
    const rawAgents = [];
    if (Array.isArray(agentsRes?.agents)) {
      rawAgents.push(...agentsRes.agents);
    } else if (agentsRes?.models && typeof agentsRes.models === 'object') {
      for (const id of ['claude', 'codex', 'gemini']) {
        const list = agentsRes.models[id];
        if (Array.isArray(list) && list.length) {
          rawAgents.push({ id, defaultModel: Array.isArray(list[0]) ? list[0][0] : String(list[0] || '') });
        }
      }
    }
    const liveWorkers = rawAgents.filter((a) => {
      const id = String(a?.id || a?.name || '');
      if (!id) return false;
      const until = this.workerCooldowns.get(id) || 0;
      return now >= until;
    });

    if (!liveWorkers.length || typeof this.d.agentCreate !== 'function' || typeof this.d.agentSend !== 'function') {
      throw Object.assign(new Error('Сейчас нет доступных облачных воркеров.'), { status: 503 });
    }

    // Параллельный опрос всех живых воркеров
    const workerResults = await Promise.all(liveWorkers.map(async (w) => {
      const id = String(w.id || w.name);
      const model = String(w.defaultModel || w.model || '');
      try {
        const sid = await this.d.agentCreate(id);
        const out = await sendResearch({
          id: sid,
          model,
          text: `Deep Research (независимый доклад по теме, с источниками и проверкой фактов):\n${q}`,
          retry: false,
        });
        if (!out) return null;
        return { id, model, text: out };
      } catch (error) {
        if (/лимит|rate\s*limit|quota/i.test(error.message)) this.workerCooldowns.set(id, Date.now() + WORKER_COOLDOWN_MS);
        return null;
      }
    }));

    const okWorkers = workerResults.filter(Boolean);
    signal?.throwIfAborted();
    if (!okWorkers.length) {
      throw Object.assign(new Error('Ни один облачный воркер не вернул доклад.'), { status: 503 });
    }

    // Иерархия Ректора: Astra -> Claude Opus -> Antigravity Neon -> Web Gemini Neon -> первый живой
    const rectorPriority = ['astra', 'claude', 'antigravity', 'gemini'];
    const rector = rectorPriority
      .map((p) => okWorkers.find((w) => w.id.toLowerCase().includes(p)))
      .find(Boolean) || okWorkers[0];

    const synthesisPrompt = [
      `Тема Deep Research: ${q}`,
      '',
      'Доклады совета агентов:',
      ...okWorkers.map((w) => `### ${w.id}\n${w.text}`),
      '',
      'Верни полный проверенный отчёт прямо в ответе в Markdown. Выдели подтверждённые факты, расхождения и выводы.',
    ].join('\n');

    let finalReport = '';
    try {
      const sid = await this.d.agentCreate(rector.id);
      finalReport = await sendResearch({ id: sid, model: rector.model, text: synthesisPrompt, retry: false }, true);
    } catch {}
    if (!finalReport) {
      finalReport = okWorkers.map((w) => `## ${w.id}\n${w.text}`).join('\n\n');
    }

    // Попытка сохранить в Obsidian через deps, если подключено
    signal?.throwIfAborted();
    let obsidianSaved = false;
    if (typeof this.d.saveObsidianResearch === 'function') {
      obsidianSaved = await this.d.saveObsidianResearch({ query: q, markdown: finalReport }).catch(() => false);
    }

    return {
      reply: finalReport,
      brain: `deep_research:${rector.id}`,
      workers: okWorkers.map((w) => w.id),
      rector: rector.id,
      obsidianSaved,
    };
  }

  async handle(req, res) {
    const url = new URL(req.url || '/', 'http://bridge');
    const got = String(req.headers['x-capri-token'] ?? url.searchParams.get('token') ?? '');
    if (!tokenMatches(got, this.d.token())) return this.send(res, 401, { error: 'bad token' });
    try {
      const pack = this.d.sprites?.() || null;
      if (req.method === 'GET' && url.pathname === '/ping') {
        const contextLimits = typeof this.d.contextLimits === 'function' ? this.d.contextLimits() : getContextLimits();
        const port = this.server?.address()?.port;
        return this.send(res, 200, {
          ok: true,
          pose: '',
          sprites: pack?.version || '',
          addresses: port ? addresses(port) : [],
          isolatedChat: true,
          modelSelection: true,
          chatRecovery: true,
          slashCommands: true,
          skillsEngine: true,
          pluginsEngine: true,
          connectorsEngine: true,
          dockerEngine: true,
          pcToolsEngine: true,
          phoneControlEngine: true,
          privateVaultSave: Boolean(this.d.savePrivateChat),
          altaiLink: typeof this.d.linkPairing === 'function',
          showNsfw: Boolean(this.d.control?.().showNsfw),
          contextLimits,
          // her browser waits for you to pass a check (2026-12-09): the phone shows it and lets you do it there
          browserHelp: typeof this.d.browserHelp === 'function' ? (this.d.browserHelp() || null) : null,
        });
      }
      // her PC browser's page, live, for a check you pass from the phone: a frame, your taps, your text
      if (url.pathname.startsWith('/browser/') && typeof this.d.browserRemote === 'function') {
        const r = this.d.browserRemote;
        if (req.method === 'GET' && url.pathname === '/browser/frame') {
          const f = await r('frame', {});
          if (!f?.jpeg) return this.send(res, 404, { error: 'браузер Альтаир сейчас не открыт' });
          res.writeHead(200, { 'content-type': 'image/jpeg', 'content-length': f.jpeg.length, 'cache-control': 'no-store', 'x-page-width': String(f.width || 0), 'x-page-height': String(f.height || 0), 'x-page-title': encodeURIComponent(f.title || '') });
          return res.end(f.jpeg);
        }
        if (req.method === 'POST' && ['/browser/tap', '/browser/type', '/browser/key', '/browser/scroll'].includes(url.pathname)) {
          const body = await this.readJson(req).catch(() => ({}));
          const out = await r(url.pathname.slice(9), body || {});
          return this.send(res, out?.ok ? 200 : 409, out || { ok: false });
        }
      }
      // ALTAI:RE link: the phone takes the onion address and its client key once (behind the bridge token)
      if (req.method === 'GET' && url.pathname === '/link/pair') {
        const pair = typeof this.d.linkPairing === 'function' ? this.d.linkPairing() : null;
        if (!pair) return this.send(res, 503, { error: 'link is not up yet' });
        return this.send(res, 200, pair);
      }
      if (req.method === 'GET' && url.pathname === '/skills') {
        const mode = url.searchParams.get('mode') || 'chat';
        const epRaw = url.searchParams.get('ephemeral');
        const ephemeral = epRaw === 'true' || epRaw === '1';
        return this.send(res, 200, this.skillsEngine().listSkills({ mode, ephemeral }));
      }
      if (req.method === 'POST' && url.pathname === '/brain/verdict') {
        const body = await this.readJson(req);
        const v = body.v === 1 || body.v === -1 ? body.v : 0;
        if (!v || typeof body.id !== 'string') return this.send(res, 400, { ok: false, error: 'Нужны id и v (1 или -1).' });
        const accepted = typeof this.d.brainVerdict === 'function' ? this.d.brainVerdict(v, body.id) === true : false;
        return this.send(res, 200, { ok: true, accepted });
      }
      if (req.method === 'POST' && url.pathname === '/skills/toggle') {
        const body = await this.readJson(req);
        const result = this.skillsEngine().toggleSkill({
          id: body.id,
          enabled: body.enabled,
          alwaysOn: body.alwaysOn,
          mode: body.mode || 'chat',
          ephemeral: body.ephemeral === true,
        });
        return this.send(res, result.ok ? 200 : 400, result);
      }
      if (req.method === 'POST' && url.pathname === '/skills/create') {
        const body = await this.readJson(req, MAX_BODY * 4);
        const result = this.skillsEngine().createSkill({
          name: body.name,
          slug: body.slug,
          category: body.category,
          description: body.description,
          body: body.body,
          alwaysOn: body.alwaysOn,
          mode: body.mode || 'chat',
          ephemeral: body.ephemeral === true,
        });
        return this.send(res, result.ok ? 200 : 400, result);
      }
      if (req.method === 'POST' && url.pathname === '/skills/install') {
        const body = await this.readJson(req, MAX_BODY * 8);
        const result = this.skillsEngine().installSkill({
          sourcePath: body.sourcePath,
          markdown: body.markdown,
          slug: body.slug,
          category: body.category,
          confirm: body.confirm === true,
          mode: body.mode || 'chat',
          ephemeral: body.ephemeral === true,
        });
        return this.send(res, (result.ok || result.confirmRequired) ? 200 : 400, result);
      }
      if (req.method === 'POST' && url.pathname === '/skills/reload') {
        const body = await this.readJson(req).catch(() => ({}));
        this.skillsEngine().reload();
        return this.send(res, 200, this.skillsEngine().listSkills({
          mode: body.mode || 'chat',
          ephemeral: body.ephemeral === true,
        }));
      }
      if (req.method === 'GET' && url.pathname === '/plugins') {
        const mode = url.searchParams.get('mode') || 'chat';
        const epRaw = url.searchParams.get('ephemeral');
        const ephemeral = epRaw === 'true' || epRaw === '1';
        return this.send(res, 200, this.pluginsEngine().listPlugins({ mode, ephemeral }));
      }
      if (req.method === 'POST' && url.pathname === '/plugins/toggle') {
        const body = await this.readJson(req);
        const result = this.pluginsEngine().togglePlugin({
          id: body.id,
          enabled: body.enabled,
          cascade: body.cascade !== false,
          mode: body.mode || 'chat',
          ephemeral: body.ephemeral === true,
        });
        return this.send(res, result.ok ? 200 : 400, result);
      }
      if (req.method === 'POST' && url.pathname === '/plugins/create') {
        const body = await this.readJson(req, MAX_BODY * 4);
        const result = this.pluginsEngine().createPlugin({
          name: body.name,
          slug: body.slug,
          category: body.category,
          description: body.description,
          skills: body.skills,
          rules: body.rules,
          commands: body.commands,
          cloudOnly: body.cloudOnly,
          vaultOnly: body.vaultOnly,
          mode: body.mode || 'chat',
          ephemeral: body.ephemeral === true,
        });
        return this.send(res, result.ok ? 200 : 400, result);
      }
      if (req.method === 'POST' && url.pathname === '/plugins/install') {
        const body = await this.readJson(req, MAX_BODY * 8);
        const result = this.pluginsEngine().installPlugin({
          sourcePath: body.sourcePath,
          manifestJson: body.manifestJson,
          slug: body.slug,
          confirm: body.confirm === true,
          mode: body.mode || 'chat',
          ephemeral: body.ephemeral === true,
        });
        return this.send(res, (result.ok || result.confirmRequired) ? 200 : 400, result);
      }
      if (req.method === 'POST' && url.pathname === '/plugins/hookify') {
        const body = await this.readJson(req, MAX_BODY * 2);
        const result = this.pluginsEngine().manageHookify({
          op: body.op,
          id: body.id,
          name: body.name,
          triggerPattern: body.triggerPattern,
          action: body.action,
          message: body.message,
          enabled: body.enabled,
          mode: body.mode || 'chat',
          ephemeral: body.ephemeral === true,
        });
        return this.send(res, result.ok ? 200 : 400, result);
      }
      if (req.method === 'POST' && url.pathname === '/plugins/reload') {
        const body = await this.readJson(req).catch(() => ({}));
        this.pluginsEngine().reload();
        return this.send(res, 200, this.pluginsEngine().listPlugins({
          mode: body.mode || 'chat',
          ephemeral: body.ephemeral === true,
        }));
      }
      if (req.method === 'GET' && url.pathname === '/connectors') {
        const mode = url.searchParams.get('mode') || 'chat';
        const epRaw = url.searchParams.get('ephemeral');
        const ephemeral = epRaw === 'true' || epRaw === '1';
        const refreshRaw = url.searchParams.get('refresh');
        const refresh = refreshRaw === '1' || refreshRaw === 'true';
        if (refresh) {
          return this.send(res, 200, await this.connectorsEngine().checkAll({ mode, ephemeral }));
        }
        return this.send(res, 200, this.connectorsEngine().listConnectors({ mode, ephemeral }));
      }
      if (req.method === 'POST' && url.pathname === '/connectors/toggle') {
        const body = await this.readJson(req);
        const result = this.connectorsEngine().toggleConnector({
          id: body.id,
          enabled: body.enabled,
          mode: body.mode || 'chat',
          ephemeral: body.ephemeral === true,
        });
        return this.send(res, result.ok ? 200 : 400, result);
      }
      if (req.method === 'POST' && url.pathname === '/connectors/check') {
        const body = await this.readJson(req).catch(() => ({}));
        const result = body.id
          ? await this.connectorsEngine().checkConnector(body.id, { mode: body.mode || 'chat', ephemeral: body.ephemeral === true })
          : await this.connectorsEngine().checkAll({ mode: body.mode || 'chat', ephemeral: body.ephemeral === true });
        return this.send(res, result.ok ? 200 : 400, result);
      }
      if (req.method === 'POST' && url.pathname === '/connectors/query') {
        const body = await this.readJson(req);
        const result = await this.connectorsEngine().queryConnector({
          id: body.id,
          query: body.query || '',
          mode: body.mode || 'chat',
          ephemeral: body.ephemeral === true,
          isCloud: false,
        });
        return this.send(res, result.ok ? 200 : 400, result);
      }
      if (req.method === 'POST' && url.pathname === '/connectors/add') {
        const body = await this.readJson(req, MAX_BODY * 2);
        const result = this.connectorsEngine().addConnector({
          name: body.name,
          slug: body.slug,
          category: body.category,
          transport: body.transport,
          url: body.url,
          command: body.command,
          args: body.args,
          token: body.token,
          cloudOnly: body.cloudOnly,
          localOnly: body.localOnly,
          confirm: body.confirm === true,
          mode: body.mode || 'chat',
          ephemeral: body.ephemeral === true,
        });
        return this.send(res, (result.ok || result.confirmRequired) ? 200 : 400, result);
      }
      if (req.method === 'POST' && url.pathname === '/connectors/remove') {
        const body = await this.readJson(req);
        const result = this.connectorsEngine().removeConnector({
          id: body.id,
          confirm: body.confirm === true,
          mode: body.mode || 'chat',
          ephemeral: body.ephemeral === true,
        });
        return this.send(res, (result.ok || result.confirmRequired) ? 200 : 400, result);
      }
      if (req.method === 'POST' && url.pathname === '/connectors/notebook-digest') {
        const body = await this.readJson(req).catch(() => ({}));
        const result = this.connectorsEngine().buildNotebookDigest(body || {});
        return this.send(res, result.ok ? 200 : 400, result);
      }
      if (req.method === 'POST' && url.pathname === '/connectors/health-sync') {
        const body = await this.readJson(req, MAX_BODY * 2);
        const result = this.connectorsEngine().saveHealthSummary(body || {});
        return this.send(res, result.ok ? 200 : 400, result);
      }
      // step 4 (2026-11-30): what the judge offers to move from the private branch into the common memory
      if (req.method === 'GET' && url.pathname === '/memory/proposals') {
        try {
          return this.send(res, 200, { ok: true, proposals: this.d.memoryProposals ? this.d.memoryProposals() : [] });
        } catch (err) {
          return this.send(res, 503, { ok: false, error: err?.message || 'Приватный Vault недоступен.' });
        }
      }
      if (req.method === 'POST' && url.pathname === '/memory/proposals/decide') {
        const body = await this.readJson(req, MAX_BODY * 2);
        if (!this.d.memoryDecide) return this.send(res, 503, { ok: false, error: 'Недоступно на ПК.' });
        try {
          const result = this.d.memoryDecide({ id: String(body.id || ''), decision: body.decision, ...(typeof body.text === 'string' && { text: body.text }) });
          return this.send(res, result.ok ? 200 : 400, result);
        } catch (err) {
          return this.send(res, 503, { ok: false, error: err?.message || 'Приватный Vault недоступен.' });
        }
      }
      if (req.method === 'POST' && url.pathname === '/memory/save-branch') {
        const body = await this.readJson(req, MAX_BODY * 2);
        if (!this.d.saveBranchMemory) {
          return this.send(res, 503, { ok: false, error: 'Сохранение веток памяти недоступно на ПК.' });
        }
        const result = this.d.saveBranchMemory({
          branch: body.branch || 'private',
          said: body.said || '',
          answer: body.answer || '',
          summary: body.summary || '',
        });
        return this.send(res, result?.ok ? 200 : 400, result || { ok: false });
      }
      if (req.method === 'POST' && url.pathname === '/connectors/configure') {
        const body = await this.readJson(req, MAX_BODY * 2);
        if (!body || typeof body !== 'object' || Array.isArray(body) || !String(body.id || '').trim()) {
          return this.send(res, 400, { ok: false, error: 'Не указан id коннектора.' });
        }
        const result = await this.connectorsEngine().configureConnector(body);
        if (result.ok) this.d.onConnectorsChanged?.(body);
        return this.send(res, result.ok ? 200 : 400, result);
      }
      if (req.method === 'GET' && url.pathname === '/docker/status') {
        const refreshRaw = url.searchParams.get('refresh');
        const refresh = refreshRaw === '1' || refreshRaw === 'true';
        return this.send(res, 200, await this.dockerEngine().getStatus({ refresh }));
      }
      if (req.method === 'POST' && url.pathname === '/docker/action') {
        const body = await this.readJson(req);
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          return this.send(res, 400, { ok: false, error: 'Некорректное тело запроса.' });
        }
        const result = await this.dockerEngine().controlStack({
          host: body.host,
          stackId: body.stackId,
          container: body.container,
          action: body.action,
          confirm: body.confirm === true,
        });
        return this.send(res, (result.ok || result.confirmRequired) ? 200 : 400, result);
      }
      if (req.method === 'GET' && url.pathname === '/tools/status') {
        const refreshRaw = url.searchParams.get('refresh');
        const refresh = refreshRaw === '1' || refreshRaw === 'true';
        return this.send(res, 200, await this.pcToolsEngine().getStatus({ refresh }));
      }
      if (req.method === 'POST' && url.pathname === '/tools/action') {
        const body = await this.readJson(req, MAX_BODY * 2);
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          return this.send(res, 400, { ok: false, error: 'Некорректное тело запроса.' });
        }
        const result = await this.pcToolsEngine().runAction({
          toolId: body.toolId,
          action: body.action,
          payload: body.payload,
        });
        return this.send(res, result.ok ? 200 : (result.blocked ? 403 : 400), result);
      }
      if (req.method === 'GET' && url.pathname === '/phone-control/status') {
        return this.send(res, 200, this.phoneControlEngine().getStatus());
      }
      if (req.method === 'POST' && url.pathname === '/phone-control/state') {
        const body = await this.readJson(req, MAX_BODY * 2);
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          return this.send(res, 400, { ok: false, error: 'Некорректное тело запроса.' });
        }
        const updated = this.phoneControlEngine().updateState(body);
        if (!updated.ok) return this.send(res, 400, updated);
        const pendingActions = this.phoneControlEngine().drainPendingActions();
        return this.send(res, 200, {
          ok: true,
          status: updated.status,
          pendingActions,
        });
      }
      if (req.method === 'POST' && url.pathname === '/phone-control/action') {
        const body = await this.readJson(req, MAX_BODY * 2);
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          return this.send(res, 400, { ok: false, error: 'Некорректное тело запроса.' });
        }
        const result = this.phoneControlEngine().queueAction({
          moduleId: body.moduleId,
          action: body.action,
          payload: body.payload,
          confirmed: body.confirmed === true,
        });
        return this.send(res, (result.ok || result.confirmRequired) ? 200 : 400, result);
      }
      // 2.95b: the Termux worker (capri_brain.py) takes the PC's commands itself and returns their output
      if (req.method === 'GET' && url.pathname === '/termux/next') {
        return this.send(res, 200, { job: this.phoneControlEngine().nextTermuxJob() });
      }
      if (req.method === 'POST' && url.pathname === '/termux/result') {
        const body = await this.readJson(req, MAX_BODY * 4);
        const result = this.phoneControlEngine().reportTermuxResult(body || {});
        return this.send(res, result.ok ? 200 : 404, result);
      }
      if (req.method === 'GET' && url.pathname === '/phone-control/termux-result') {
        return this.send(res, 200, this.phoneControlEngine().termuxResult(url.searchParams.get('id') || ''));
      }
      if (req.method === 'POST' && url.pathname === '/phone-control/action-result') {
        const body = await this.readJson(req, MAX_BODY);
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          return this.send(res, 400, { ok: false, error: 'Некорректное тело запроса.' });
        }
        const result = this.phoneControlEngine().reportActionResult({
          actionId: body.actionId,
          ok: body.ok,
          message: body.message,
        });
        return this.send(res, result.ok ? 200 : 400, result);
      }
      if (req.method === 'GET' && url.pathname === '/commands') {
        const mode = url.searchParams.get('mode') || 'chat';
        const ephemeral = url.searchParams.get('ephemeral') === 'true';
        const agent = url.searchParams.get('agent') || null;
        const pct = url.searchParams.get('pct') ?? url.searchParams.get('contextPct');
        const sessionId = url.searchParams.get('sessionId') || null;
        return this.send(res, 200, this.slashEngine().listCommands({ mode, ephemeral, agent, pct, sessionId }));
      }
      if (req.method === 'POST' && url.pathname === '/commands/run') {
        const body = await this.readJson(req, MAX_BODY * 4);
        const mode = String(body.mode || 'chat');
        const ephemeral = body.ephemeral === true;
        if (this.d.externalBlocked?.(String(body.text || '')) && !isIsolatedMode({ mode, ephemeral })) {
          // Enforce Tor/secret guard if text triggers external block and calls cloudOnly command.
          const parsed = parseSlashInput(body.text, this.slashEngine().registry());
          if (parsed.chain.some((c) => c.cloudOnly)) {
            const msg = 'Команда недоступна в режиме Tor-изоляции или при наличии секретов.';
            return this.send(res, 403, { handled: true, instant: true, error: msg, reply: msg });
          }
        }
        const result = await this.slashEngine().run(body);
        if (result?.error && isIsolatedMode({ mode, ephemeral }) && /недоступна в изолированном режиме/i.test(result.error)) {
          return this.send(res, 403, result);
        }
        return this.send(res, 200, result);
      }
      if (req.method === 'POST' && url.pathname === '/chat/confirm') {
        const body = await this.readJson(req);
        const finish = typeof body.id === 'string' ? this.phoneAsks?.get(body.id) : null;
        if (!finish) return this.send(res, 404, { error: 'Вопрос уже закрыт.' });
        finish(body.answer === 'yes' ? 'yes' : 'no');
        return this.send(res, 200, { ok: true });
      }
      if (req.method === 'POST' && url.pathname === '/chat/compact') {
        const body = await this.readJson(req, MAX_BODY * 8);
        if (body.history !== undefined) {
          if (!Array.isArray(body.history) || body.history.length > MAX_CHAT_HISTORY_ROWS || body.history.some((row) =>
            !row || !['user', 'assistant', 'system'].includes(row.role) || typeof row.content !== 'string' || row.content.length > 24000)) {
            return this.send(res, 400, { ok: false, error: 'Некорректная история разговора.' });
          }
        }
        const result = await this.compactChat(body);
        return this.send(res, 200, result);
      }
      if (req.method === 'POST' && url.pathname === '/agents/compact') {
        const body = await this.readJson(req);
        if (typeof body.id !== 'string' || !body.id.trim()) {
          return this.send(res, 400, { ok: false, error: 'Укажи идентификатор сессии.' });
        }
        if (typeof this.d.agentCompact !== 'function') {
          return this.send(res, 503, { ok: false, error: 'Сжатие сессий агентов недоступно.' });
        }
        const result = await this.d.agentCompact({ id: body.id.trim(), focus: String(body.focus || '').trim() });
        return this.send(res, 200, result);
      }
      if (req.method === 'GET' && url.pathname === '/suggestions') {
        const mode = url.searchParams.get('mode') || 'chat';
        const force = url.searchParams.get('refresh') === 'true';
        return this.send(res, 200, await this.getSuggestions(mode, force));
      }
      if (req.method === 'GET' && url.pathname === '/sprites') {
        return this.send(res, 200, { pack: pack?.pack || 'capri_pc', version: pack?.version || '', poses: pack?.poses || [] });
      }
      if (req.method === 'GET' && url.pathname === '/sprites/pack.zip') {
        if (!pack) return this.send(res, 404, { error: 'no sprites' });
        res.writeHead(200, { 'content-type': 'application/zip', 'content-length': pack.zip.length });
        return res.end(pack.zip);
      }
      if (req.method === 'GET' && url.pathname.startsWith('/gallery/')) {
        const name = decodeURIComponent(url.pathname.slice('/gallery/'.length));
        const file = this.d.galleryFile?.(name);
        if (!file) return this.send(res, 404, { error: 'no picture' });
        res.writeHead(200, { 'content-type': /\.webm$/i.test(name) ? 'video/webm' : 'image/png', 'content-length': file.length });
        return res.end(file);
      }
      // the phone's gallery (2026-11-27): /media?scope=chat|private|nsfw — the list; /media/<scope>/<name>[?thumb=1]
      if (req.method === 'GET' && url.pathname === '/media') {
        const g = this.d.mediaGallery?.();
        if (!g) return this.send(res, 503, { ok: false, error: 'Галерея недоступна.' });
        return this.send(res, 200, { ok: true, ...g.list(url.searchParams.get('scope') || 'chat', { offset: url.searchParams.get('offset'), limit: url.searchParams.get('limit') }) });
      }
      if (req.method === 'GET' && url.pathname.startsWith('/media/')) {
        const g = this.d.mediaGallery?.();
        const [scope, ...rest] = url.pathname.slice('/media/'.length).split('/');
        const f = g?.file(decodeURIComponent(scope || ''), decodeURIComponent(rest.join('/')));
        if (!f) return this.send(res, 404, { error: 'no picture' });
        const thumb = url.searchParams.get('thumb') === '1' && !/^video\//.test(f.mime) ? this.d.mediaThumb?.(f.path) : null;
        let body;
        try { body = thumb || fs.readFileSync(f.path); } catch { return this.send(res, 404, { error: 'no picture' }); }
        res.writeHead(200, { 'content-type': thumb ? 'image/jpeg' : f.mime, 'content-length': body.length, 'cache-control': 'private, max-age=86400', 'x-content-type-options': 'nosniff' });
        return res.end(body);
      }
      if (req.method === 'DELETE' && url.pathname.startsWith('/media/')) {
        const g = this.d.mediaGallery?.();
        if (!g) return this.send(res, 503, { ok: false, error: 'Галерея недоступна.' });
        const [scope, ...rest] = url.pathname.slice('/media/'.length).split('/');
        const decodedScope = decodeURIComponent(scope || '');
        const removed = g.remove(decodedScope, decodeURIComponent(rest.join('/')));
        if (!removed?.ok) return this.send(res, 404, { ok: false, error: removed?.error || 'no picture' });
        if (decodedScope === 'chat') this.d.onGalleryChanged?.();
        return this.send(res, 200, { ok: true, name: removed.name });
      }
      if (req.method === 'DELETE' && url.pathname.startsWith('/files/')) {
        const id = decodeURIComponent(url.pathname.slice('/files/'.length));
        const removed = removeArtifact(id, { deleteFile: true });
        if (!removed?.ok) return this.send(res, 404, { ok: false, error: removed?.error || 'file not found' });
        this.d.onGalleryChanged?.();
        return this.send(res, 200, { ok: true, id: removed.id });
      }
      if (req.method === 'GET' && url.pathname.startsWith('/files/')) {
        const id = decodeURIComponent(url.pathname.slice('/files/'.length));
        const art = getArtifact(id);
        if (!art) return this.send(res, 404, { error: 'file not found' });
        let stat;
        try {
          stat = fs.statSync(art.path);
          if (!stat.isFile()) return this.send(res, 404, { error: 'file not found' });
        } catch {
          return this.send(res, 404, { error: 'file not found' });
        }
        if (url.searchParams.get('thumb') === '1' && (VIDEO_RE.test(art.name) || String(art.mime || '').startsWith('video/'))) {
          const thumbKey = crypto.createHash('sha1').update(`${id}:${stat.mtimeMs}:${stat.size}`).digest('hex').slice(0, 16);
          const thumbPath = path.join(os.tmpdir(), `capri-vthumb-${thumbKey}.jpg`);
          if (!fs.existsSync(thumbPath)) {
            const { ffmpegBin } = videoEngine.defaultBins();
            const tryFrame = (ss) => videoEngine.execFilePromise(ffmpegBin, [
              '-y', '-v', 'error', '-ss', ss, '-i', art.path, '-frames:v', '1', '-vf', 'scale=480:-1', '-q:v', '5', thumbPath,
            ], { timeout: 12000 }).catch(() => {});
            await tryFrame('0.5');
            if (!fs.existsSync(thumbPath)) await tryFrame('0');
          }
          if (!fs.existsSync(thumbPath)) return this.send(res, 404, { error: 'thumb unavailable' });
          const thumbStat = fs.statSync(thumbPath);
          res.writeHead(200, {
            'Content-Type': 'image/jpeg',
            'Content-Length': thumbStat.size,
            'X-Content-Type-Options': 'nosniff',
            'Cache-Control': 'private, max-age=3600',
          });
          return fs.createReadStream(thumbPath).pipe(res);
        }
        const total = stat.size;
        const headers = {
          'Content-Type': art.mime || mimeFor(art.name),
          'X-Content-Type-Options': 'nosniff',
          'Content-Disposition': `inline; filename*=UTF-8''${encodeURIComponent(art.name)}`,
          'Accept-Ranges': 'bytes',
        };
        if (path.extname(art.name).toLowerCase() === '.svg' || art.mime === 'image/svg+xml') {
          headers['Content-Security-Policy'] = "default-src 'none'";
        }
        const range = req.headers.range;
        if (typeof range === 'string' && range.startsWith('bytes=')) {
          const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
          if (!m || (!m[1] && !m[2])) {
            res.writeHead(416, { 'Content-Range': `bytes */${total}` });
            return res.end();
          }
          const start = m[1] ? Number.parseInt(m[1], 10) : Math.max(0, total - Number.parseInt(m[2], 10));
          const end = m[2] ? Math.min(total - 1, Number.parseInt(m[2], 10)) : total - 1;
          if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start > end || end >= total) {
            res.writeHead(416, { 'Content-Range': `bytes */${total}` });
            return res.end();
          }
          headers['Content-Range'] = `bytes ${start}-${end}/${total}`;
          headers['Content-Length'] = end - start + 1;
          res.writeHead(206, headers);
          return fs.createReadStream(art.path, { start, end }).pipe(res);
        }
        headers['Content-Length'] = total;
        res.writeHead(200, headers);
        return fs.createReadStream(art.path).pipe(res);
      }
      if (req.method === 'GET' && url.pathname.startsWith('/audio/')) {
        this.pruneAudio();
        const a = this.audio.get(url.pathname.slice('/audio/'.length));
        if (!a) return this.send(res, 404, { error: 'no audio' });
        res.writeHead(200, { 'content-type': 'audio/mpeg', 'content-length': a.data.byteLength });
        return res.end(Buffer.from(a.data));
      }
      if (req.method === 'POST' && url.pathname === '/speak') {
        const body = await this.readJson(req);
        const text = String(body.text || '').trim();
        const speakOpts = {
          // inline = the ring's opening line, part of the call: no stress marks there either
          ...(body.inline === true && { accentMode: CALL_ACCENT_MODE }),
          ...(body.preset && { preset: body.preset }),
          ...(body.emotion && { emotion: body.emotion }),
          ...(body.reaction && { reaction: body.reaction }),
          ...(body.branch && { branch: body.branch }),
          ...(body.mode && { mode: body.mode }),
        };
        if (!text && !speakOpts.reaction) return this.send(res, 400, { ok: false, error: 'Нужен текст для озвучки.' });
        if (typeof this.d.speak !== 'function') return this.send(res, 503, { ok: false, error: 'Озвучка на ПК недоступна.' });
        const g = this.greeting;
        const prepared = g && !Object.keys(speakOpts).some((k) => k !== 'accentMode') && g.text === text && Date.now() - g.at < GREETING_TTL_MS
          ? await g.p : null;
        const data = prepared || await this.d.speak(text, speakOpts).catch((err) => {
          console.warn('[altair] /speak error:', err?.message || err);
          return null;
        });
        if (!data) return this.send(res, 503, { ok: false, error: 'Не удалось озвучить ответ на ПК.' });
        const id = `${crypto.randomUUID().replace(/-/g, '')}.mp3`;
        this.audio.set(id, { data, at: Date.now() });
        this.pruneAudio();
        // inline: the phone gets the MP3 in this answer and skips a GET (a new Tor stream each)
        return this.send(res, 200, {
          ok: true, audio: `/audio/${id}`,
          ...(body.inline === true && { audioBase64: Buffer.from(data).toString('base64') }),
        });
      }
      // incoming call from the PC (2026-12-21): the phone long-polls, answers, and links the live call
      if (req.method === 'GET' && url.pathname === '/ring/wait') {
        const timeoutMs = Number(url.searchParams.get('timeout') || 25) * 1000;
        const ring = await ringQueue.wait(timeoutMs);
        if (ring?.text) this.prewarmGreeting(ring.text);
        return this.send(res, 200, { ok: true, ring });
      }
      if (req.method === 'POST' && url.pathname === '/ring/answer') {
        const body = await this.readJson(req);
        const r = ringQueue.answer(body.id, body.accept === true);
        return this.send(res, r.ok ? 200 : 409, r);
      }
      if (req.method === 'POST' && url.pathname === '/ring/hangup') {
        const body = await this.readJson(req);
        const r = ringQueue.hangUp(body.id);
        if (r.ok) releaseCallCam(this.callEarDiagnostics, r.callId);
        return this.send(res, r.ok ? 200 : 404, r);
      }
      // The paired phone may send one bounded PCM phrase when GigaAM is unavailable on-device.
      // Raw WAV avoids the base64 expansion on the paired transport; older clients can still send JSON.
      if (req.method === 'POST' && url.pathname === '/call/listen') {
        const mime = String(req.headers['content-type'] || '').split(';', 1)[0].trim().toLowerCase();
        const raw = mime === 'audio/wav';
        const body = raw ? {
          ringId: req.headers['x-capri-ring-id'],
          callId: req.headers['x-capri-call-id'],
        } : await this.readJson(req, 1100000);
        const { callId, ringId } = body;
        const session = typeof callId === 'string' && callId ? this.callEngine.get(callId) : null;
        const active = () => {
          const ring = typeof ringId === 'string' && ringId ? ringQueue.status(ringId) : null;
          return Boolean(session && this.callEngine.get(callId) === session && !session.endedAt && !session.micMuted &&
            ring?.ok && ring.state === 'accepted' && ring.callId === callId);
        };
        // Raw uploads are scoped before starting to consume the body; legacy IDs live in the JSON.
        if (!active()) {
          return this.send(res, 409, { ok: false, error: 'Нет активного звонка.' });
        }
        this.ringListening ??= new Set();
        if (this.ringListening.has(callId)) return this.send(res, 429, { ok: false, error: 'Фраза уже распознаётся.' });
        this.ringListening.add(callId);
        try {
          let wav;
          if (raw) {
            try {
              wav = await readCallWav(req);
            } catch (err) {
              if (res.destroyed) return;
              res.setHeader('connection', 'close');
              return this.send(res, err.status || 400, { ok: false, error: err.message || 'bad WAV upload' });
            }
          } else {
            const encoded = body.wav;
            if (typeof encoded !== 'string' || encoded.length > 1066728 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
              return this.send(res, 400, { ok: false, error: 'Нужен короткий WAV.' });
            }
            wav = Buffer.from(encoded, 'base64');
          }
          if (!active()) {
            return this.send(res, 409, { ok: false, error: 'Звонок завершён или микрофон выключен.' });
          }
          if (!isCallWav(wav)) {
            return this.send(res, 400, { ok: false, error: 'Неверный формат WAV.' });
          }
          try {
            const form = new FormData();
            form.append('file', new Blob([wav], { type: 'audio/wav' }), 'phrase.wav');
            form.append('mode', 'wake');
            if (this.callEarDiagnostics.length) {
              form.append('call_ears', this.callEarDiagnostics.join(','));
              if (isCallEarScope(session.id)) form.append('call_scope', session.id);
            }
            const result = await fetch(CALL_EARS_URL + '/v1/audio/transcriptions', {
              method: 'POST', body: form, redirect: 'error', signal: AbortSignal.timeout(20000),
            });
            if (!result.ok) throw new Error('ears unavailable');
            const answer = await result.json();
            if (!active()) {
              return this.send(res, 409, { ok: false, error: 'Звонок завершён или микрофон выключен.' });
            }
            return this.send(res, 200, { ok: true, text: String(answer.text || '').trim().slice(0, 4000),
              ...(this.callEarDiagnostics.length && { callEars: safeCallExtras(this.callEarDiagnostics, answer.callEars) }) });
          } catch {
            return this.send(res, 503, { ok: false, error: 'Уши GigaAM на ПК недоступны.' });
          }
        } finally {
          this.ringListening.delete(callId);
        }
      }
      if (req.method === 'POST' && url.pathname === '/call/start') {
        const body = await this.readJson(req, MAX_BODY * 4);
        // a call that answers a ring: what the caller said opens the conversation
        const ring = body.ringId ? ringQueue.status(body.ringId) : null;
        const ringOk = ring?.ok && ring.state === 'accepted';
        if (body.ringId && (!ringOk || ring.callId)) {
          return this.send(res, 409, { ok: false, error: 'Вызов не принят или звонок уже начат.' });
        }
        const history = Array.isArray(body.history) ? body.history.slice() : [];
        if (ringOk) history.push({ role: 'assistant', content: ring.text });
        const started = this.callEngine.start({
          chatId: body.chatId,
          mode: body.mode || 'chat',
          privateMode: body.privateMode === true,
          ephemeral: body.ephemeral === true,
          model: body.model || 'auto',
          effort: body.effort ?? null,
          speed: body.speed ?? 1.0,
          source: ringOk ? 'ring' : (body.source || 'phone'),
          history,
        });
        const linked = ringOk && started?.callId && ringQueue.linkCall(ring.id, started.callId).ok;
        return this.send(res, 200, linked ? { ...started, callListenWav: true } : started);
      }
      if (req.method === 'GET' && url.pathname === '/call/status') {
        const callId = url.searchParams.get('callId') || '';
        const snap = this.callEngine.snapshot(this.callEngine.get(callId));
        if (!snap) return this.send(res, 404, { ok: false, error: 'Звонок не найден.' });
        return this.send(res, 200, { ok: true, ...snap });
      }
      if (req.method === 'POST' && url.pathname === '/call/controls') {
        const body = await this.readJson(req);
        const session = this.callEngine.get(body.callId);
        if (!session || session.endedAt) return this.send(res, 404, { ok: false, error: 'Звонок не активен.' });
        if (body.model !== undefined && isCloudCallModel(body.model) && session.isolated) {
          return this.send(res, 403, { ok: false, error: 'Облачные модели недоступны в изолированном режиме.' });
        }
        const snap = this.callEngine.updateControls(body.callId, body);
        return this.send(res, 200, { ok: true, ...snap });
      }
      if (req.method === 'POST' && url.pathname === '/call/frame') {
        const body = await this.readJson(req, 3 * 1024 * 1024);
        const r = this.callEngine.pushFrame(body.callId, {
          dataBase64: body.dataBase64 || body.data,
          mime: body.mime,
          source: body.source,
          label: body.label,
        });
        return this.send(res, r.ok ? 200 : 400, r);
      }
      if (req.method === 'POST' && url.pathname === '/call/interrupt') {
        const body = await this.readJson(req);
        const r = this.callEngine.interrupt(body.callId);
        return this.send(res, r.ok ? 200 : 404, r);
      }
      if (req.method === 'POST' && url.pathname === '/call/turn') {
        const body = await this.readJson(req, 24 * 1024 * 1024);
        return await this.handleCallTurn(req, res, body);
      }
      if (req.method === 'POST' && url.pathname === '/call/end') {
        const body = await this.readJson(req);
        const session = this.callEngine.get(body.callId);
        const ended = await this.callEngine.end(body.callId);
        if (body.ringId) ringQueue.hangUp(body.ringId);
        if (ended?.ok && session?.source === 'ring') releaseCallCam(this.callEarDiagnostics, session.id);
        if (ended?.ok && !ended.isolated && ended.turnsCount > 0) {
          const savedId = this.d.log?.({
            said: `Голосовой звонок (${ended.turnsCount} реплик, ${ended.durationSec} с)`,
            answer: `Транскрипт сохранён: ${ended.filename}${ended.obsidianPath ? `\nObsidian: ${ended.obsidianPath}` : ''}`,
            model: ended.model || 'auto',
            via: session?.source === 'desktop' ? 'desktop' : 'phone',
            chatId: ended.chatId || '',
          });
          if (savedId) ended.savedChatId = savedId;
        }
        return this.send(res, ended.ok ? 200 : 404, ended);
      }
      if (req.method === 'GET' && url.pathname === '/status') {
        const s = await this.d.status?.();
        return this.send(res, 200, s || {});
      }
      if (req.method === 'POST' && url.pathname === '/free-vram') {
        const r = await this.d.freeVram?.();
        return this.send(res, 200, r || { ok: true });
      }
      if (req.method === 'GET' && url.pathname === '/clipboard') {
        const text = await this.d.getClipboard?.();
        return this.send(res, 200, { text: String(text || '') });
      }
      if (req.method === 'POST' && url.pathname === '/clipboard') {
        const body = await this.readJson(req);
        await this.d.setClipboard?.(String(body.text ?? '').slice(0, 20000));
        return this.send(res, 200, { ok: true });
      }
      if (req.method === 'GET' && url.pathname === '/control') return this.send(res, 200, this.d.control());
      if (req.method === 'POST' && url.pathname === '/control') {
        const patch = controlPatch(await this.readJson(req));
        if (!patch) return this.send(res, 400, { error: 'not allowed from the phone' });
        return this.send(res, 200, this.d.applyControl(patch));
      }
      if (req.method === 'POST' && url.pathname === '/event') {
        const kind = String((await this.readJson(req)).kind ?? '').trim();
        if (/^[a-z_]{1,32}$/.test(kind)) this.d.event(kind);
        return this.send(res, 200, { ok: true });
      }
      if (req.method === 'POST' && url.pathname === '/tool') {
        const body = await this.readJson(req);
        if (!['search', 'pim'].includes(body.tool) || typeof body.text !== 'string' ||
            !body.text.trim() || body.text.length > 4000) {
          return this.send(res, 400, { error: 'Неверный инструмент или текст запроса.' });
        }
        const flags = parsePromptFlags(body.text, body);
        if (!flags.text) return this.send(res, 400, { error: 'Введите запрос.' });
        if (flags.ephemeral || flags.privateMode || flags.localOnly || flags.deepResearch || this.d.externalBlocked?.(flags.text)) {
          return this.send(res, 403, { error: 'Инструмент недоступен для этого запроса.' });
        }
        if (body.tool === 'search') {
          const result = await this.turn({ ...flags, text: `найди в сети: ${flags.text}` }, false);
          return this.send(res, result.brain === 'error' ? 503 : 200, result.brain === 'error' ? { error: result.reply } : result);
        }
        if (!this.d.readPim) return this.send(res, 503, { error: 'Почта и календарь недоступны.' });
        return this.send(res, 200, await this.d.readPim(flags.text));
      }
      if (req.method === 'POST' && url.pathname === '/deep-research/stop') {
        const { requestId } = await this.readJson(req);
        if (typeof requestId !== 'string' || !RESEARCH_ID.test(requestId)) {
          return this.send(res, 400, { error: 'Неверный идентификатор исследования.' });
        }
        const active = this.researchRequests.get(requestId);
        if (active) {
          active.abort();
        } else if (!this.researchResults.has(requestId)) {
          if (this.researchResults.size + this.researchRequests.size >= 128) {
            return this.send(res, 429, { error: 'Хранилище недавних задач заполнено.' });
          }
          this.rememberResearch(requestId, { stopped: true });
        }
        return this.send(res, 200, { ok: true, state: active ? 'stopping' : this.researchResults.get(requestId).state });
      }
      if (req.method === 'GET' && url.pathname === '/deep-research/result') {
        const id = url.searchParams.get('requestId') || '';
        if (!RESEARCH_ID.test(id)) return this.send(res, 400, { error: 'Неверный идентификатор исследования.' });
        return this.send(res, 200, this.researchStatus(id));
      }
      if (req.method === 'GET' && url.pathname === '/activity') {
        // the feed of one turn; `since`: the last version the phone has (a reconnect asks only the rest)
        const id = url.searchParams.get('id') || '';
        if (!RESEARCH_ID.test(id)) return this.send(res, 400, { error: 'Неверный идентификатор хода.' });
        const since = url.searchParams.get('since') || 0;
        const live = url.searchParams.get('live') === '1' && this.liveActivity.read(id, since);
        if (live) {
          res.setHeader('Cache-Control', 'no-store');
          return this.send(res, 200, { ...live, transient: true });
        }
        const feed = this.journal.read(id, since);
        return this.send(res, 200, feed || { id, version: 0, done: false, state: 'missing', entries: [] });
      }
      if (req.method === 'GET' && url.pathname === '/deep-research/activity') {
        const id = url.searchParams.get('requestId') || '';
        if (!RESEARCH_ID.test(id)) return this.send(res, 400, { error: 'Неверный идентификатор исследования.' });
        const trace = this.researchActivity.get(id);
        const groups = this.d.quotaSnapshot?.().groups || [];
        const now = Date.now();
        const visible = trace && trace.until > now;
        const pools = visible ? new Set([...trace.groups].filter(([, until]) => until > now).map(([pool]) => pool)) : new Set();
        return this.send(res, 200, { running: Boolean(visible && trace.until === Infinity),
          steps: visible ? [...trace.steps.values()] : [], groups: groups.filter((group) => pools.has(group.id)) });
      }
      if (req.method === 'POST' && url.pathname === '/deep-research') {
        const body = await this.readJson(req);
        const flags = parsePromptFlags(String(body.query ?? body.text ?? '').slice(0, 4000), body);
        const { requestId } = body;
        const kind = body.kind ?? 'deep';
        if (kind !== 'deep' && kind !== 'council') return this.send(res, 400, { error: 'Неизвестный тип исследования.' });
        if (requestId !== undefined && (typeof requestId !== 'string' || !RESEARCH_ID.test(requestId))) {
          return this.send(res, 400, { error: 'Неверный идентификатор исследования.' });
        }
        const background = body.background === true;
        if (background && !requestId) return this.send(res, 400, { error: 'Требуется идентификатор исследования.' });
        if (requestId && this.researchStatus(requestId).state !== 'missing') {
          const current = this.researchStatus(requestId);
          if (background || !current.result) return this.send(res, 200, current);
          return this.send(res, current.status, current.result);
        }
        if (requestId && this.researchResults.size + this.researchRequests.size >= 128) {
          return this.send(res, 429, { error: 'Хранилище недавних задач заполнено.' });
        }
        const abort = new AbortController();
        if (requestId) this.researchRequests.set(requestId, abort);
        for (const [id, trace] of this.researchActivity) {
          if (trace.until <= Date.now()) this.researchActivity.delete(id);
        }
        const trace = { until: Infinity, steps: new Map(), groups: new Map(), workers: new Map() };
        if (requestId) {
          this.researchActivity.set(requestId, trace);
          this.journal.begin(requestId, { isolated: Boolean(this.d.externalBlocked?.(flags.text)) });
          this.journal.add(requestId, 'start', { kind: 'phase', name: kind === 'council' ? 'council' : 'research', state: 'running' });
        }
        const notifyActivity = ({ runId, agent, model, event, pool }) => {
          if (!requestId || abort.signal.aborted) return;
          const group = pool || this.d.quotaGroup?.(agent, model);
          this.journal.add(requestId, `${runId}:${event.kind === 'turn' ? 'turn' : event.id}`, { ...event, agent, group, model });
          if (group && event.kind === 'turn') {
            if (event.state === 'running') trace.workers.set(runId, group);
            else trace.workers.delete(runId);
            trace.groups.set(group, [...trace.workers.values()].includes(group) ? Infinity : Date.now() + 6000);
          }
          const key = event.kind === 'turn' ? runId : `${runId}:${event.id}`;
          trace.steps.set(key, { agent, ...event });
          if (trace.steps.size > 32) trace.steps.delete(trace.steps.keys().next().value);
        };
        const disconnect = () => { if (!res.writableEnded) abort.abort(); };
        if (!requestId) res.once('close', disconnect);
        const run = async () => {
          let result;
          let status = 200;
          try {
            const rector = typeof body.rector === 'string' && /^[a-z-]{2,20}$/.test(body.rector) ? body.rector : undefined;
            const options = { ...flags, rector, signal: abort.signal, notifyActivity };
            result = kind === 'council'
              ? await this.runMobileCouncil(flags.text, options)
              : await this.runDeepResearch(flags.text, options);
          } catch (error) {
            status = Number.isInteger(error.status) ? error.status : 500;
            result = { error: status === 500 ? 'Исследование завершилось ошибкой.' : error.message };
          }
          if (abort.signal.aborted) {
            result = { stopped: true };
            status = 200;
          }
          trace.until = Date.now() + 6000;
          for (const [group, until] of trace.groups) {
            if (until > Date.now()) trace.groups.set(group, trace.until);
          }
          if (abort.signal.aborted) {
            for (const step of trace.steps.values()) {
              if (step.state === 'running') step.state = 'stopped';
            }
          }
          if (requestId) {
            const expiry = setTimeout(() => {
              if (this.researchActivity.get(requestId) === trace) this.researchActivity.delete(requestId);
            }, 6000);
            expiry.unref();
          }
          res.off('close', disconnect);
          if (requestId) {
            this.journal.add(requestId, 'start', { kind: 'phase', name: kind === 'council' ? 'council' : 'research',
              state: abort.signal.aborted ? 'stopped' : status === 200 && !result?.rectorFailed ? 'done' : 'failed' });
            this.journal.finish(requestId, abort.signal.aborted ? 'stopped' : status === 200 ? 'done' : 'failed');
            this.rememberResearch(requestId, result, status);
            this.researchRequests.delete(requestId);
          }
          return { result, status };
        };
        if (background) {
          void run();
          return this.send(res, 202, this.researchStatus(requestId));
        }
        const { result, status } = await run();
        if (!res.destroyed) return this.send(res, status, result);
        return;
      }
      if (req.method === 'POST' && url.pathname === '/chat/private/save') {
        if (!this.d.savePrivateChat) return this.send(res, 503, { error: 'Приватный Vault недоступен.' });
        const { chatId, history } = await this.readJson(req, 2 * 1024 * 1024);
        try {
          await this.d.savePrivateChat(chatId, history);
          return this.send(res, 200, { saved: true });
        } catch (err) {
          const status = [400, 403, 409, 413].includes(err?.status) ? err.status : 503;
          return this.send(res, status, { error: status === 503 ? 'Приватный Vault недоступен.' : err.message });
        }
      }
      const chatStatus = req.method === 'GET' && url.pathname === '/chat/status';
      const chatStop = req.method === 'POST' && url.pathname === '/chat/stop';
      if (chatStatus || chatStop) {
        const requestId = chatStatus ? url.searchParams.get('requestId') : (await this.readJson(req)).requestId;
        if (typeof requestId !== 'string' || !RESEARCH_ID.test(requestId)) {
          return this.send(res, 400, { error: 'Некорректный идентификатор сообщения.' });
        }
        const entry = this.chatRequests.get(requestId);
        const owner = crypto.createHash('sha256').update(got).digest('hex');
        if (chatStop && !entry) {
          if (!this.freeChatRequestSlot()) return this.send(res, 503, { error: 'ПК занят. Повтори отправку позже.' });
          const tombstone = { owner, fingerprint: null, state: 'stopped', result: Promise.resolve(CHAT_STOPPED) };
          this.chatRequests.set(requestId, tombstone);
          this.expireChatRequest(requestId, tombstone, ISOLATED_CHAT_REQUEST_TTL_MS);
          return this.send(res, 200, { state: 'stopped' });
        }
        if (entry?.owner !== owner) return this.send(res, 404, { error: 'Запрос не найден.' });
        if (chatStop && entry.abort) {
          entry.state = 'stopped';
          entry.abort.abort();
        }
        return this.send(res, 200, { state: entry.state });
      }
      if (req.method === 'POST' && url.pathname === '/chat') {
        // up to 10 attachments: pictures (shrunk to ~1600 px on the phone) and files (documents, video, music)
        const body = await this.readJson(req, MAX_BODY + Math.ceil((MAX_CHAT_IMAGES * MAX_CHAT_IMAGE_BYTES + MAX_CHAT_FILES_TOTAL) / 3) * 4);
        if (body.text != null && typeof body.text !== 'string') return this.send(res, 400, { error: 'Некорректный текст сообщения.' });
        const rawText = (body.text ?? '').replace(/\u0000/g, '').trim();
        if (rawText.length > 24000) return this.send(res, 400, { error: 'Сообщение длиннее 24 000 символов.' });
        const images = Array.isArray(body.files)
          ? body.files.filter((f) => f && String(f.mime || '').startsWith('image/') && f.data).map((f) => String(f.data)).slice(0, MAX_CHAT_IMAGES)
          : [];
        const docAttachments = Array.isArray(body.files)
          ? body.files.filter((f) => f && !String(f.mime || '').startsWith('image/') && f.name && typeof f.data === 'string').slice(0, MAX_CHAT_FILES)
          : [];
        if (!rawText && !images.length && !docAttachments.length) return this.send(res, 400, { error: 'empty' });
        const imagePrompt = images.length > 1
          ? 'Пользователь прислал несколько картинок без подписи. Реагируй коротко и по-человечески по сути (без длинных разборов каждого элемента).'
          : 'Пользователь прислал картинку без подписи. Если это мем или шутка — отреагируй коротко и живо по сути, без лекций и «итоговых вердиктов»; если скрин/задача — коротко ответь по делу.';
        const extractedBlocks = [];
        for (const f of docAttachments) {
          const safeName = path.basename(String(f.name)).replace(/[<>|"\x00-\x1f?*\\/]/g, '_');
          if (!safeName) continue;
          const bytes = Buffer.from(f.data, 'base64');
          const mime = String(f.mime || '');
          const sizeMb = (bytes.length / 1048576).toFixed(1);
          // every file is named to the model, even one she cannot read (it was dropped silently before)
          if (!bytes.length || bytes.length > MAX_CHAT_FILE_BYTES) {
            extractedBlocks.push(`[Вложение: ${safeName} (${mime || 'файл'}, ${sizeMb} МБ) — слишком большое, не разбирала]`);
            continue;
          }
          const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'capri-chat-att-'));
          const tmpFile = path.join(tmpDir, safeName);
          try {
            fs.writeFileSync(tmpFile, bytes);
            const isAudio = AUDIO_RE.test(mime) || AUDIO_RE.test(safeName);
            const isVideo = !isAudio && (VIDEO_RE.test(mime) || VIDEO_RE.test(safeName));
            if (isAudio || isVideo) {
              // Contact sheets + timestamps (up to 18 frames) + Whisper transcript + AudioSet SFX/music timeline
              const parts = [`[Вложение: ${safeName} (${isVideo ? 'видео' : 'аудио'}, ${sizeMb} МБ)]`];
              const customTrans = typeof this.d.transcribeMedia === 'function';
              const mediaRes = typeof this.d.analyzeVideo === 'function'
                ? await this.d.analyzeVideo(tmpFile, { audioOnly: isAudio, skipWhisper: customTrans, identifyAllowed: !['private', 'nsfw', 'tor'].includes(String(body.mode || '')) }).catch(() => null)
                : await videoEngine.analyzeLocalMedia(tmpFile, { audioOnly: isAudio, skipWhisper: customTrans }).catch(() => null);
              if (isVideo && images.length < MAX_CHAT_IMAGES) {
                let sheets = Array.isArray(mediaRes?.sheetsBase64) && mediaRes.sheetsBase64.length
                  ? mediaRes.sheetsBase64.slice(0, MAX_CHAT_IMAGES - images.length)
                  : [];
                if (!sheets.length) sheets = await videoStills(tmpFile, Math.min(3, MAX_CHAT_IMAGES - images.length));
                const firstIdx = images.length + 1;
                images.push(...sheets);
                if (sheets.length) {
                  const labels = Array.isArray(mediaRes?.sheetLabels) && mediaRes.sheetLabels.length
                    ? mediaRes.sheetLabels.join('; ')
                    : `начало, середина, конец`;
                  parts.push(`Контакт-листы кадров видео (${labels}) приложены картинками ${firstIdx}–${images.length}.`);
                }
              }
              const tr = customTrans ? await this.d.transcribeMedia(tmpFile).catch(() => null) : null;
              const speechText = (tr?.ok && tr.text) ? String(tr.text) : (mediaRes?.transcript || '');
              if (speechText) {
                const fit = videoEngine.fitTranscript(speechText, 6000);
                parts.push(`Расшифровка речи${fit.file ? ` (выдержки по всей записи; полный текст: ${fit.file})` : ''}:\n${fit.text}`);
              }
              else parts.push('Речи не разобрала (тишина, музыка или нет распознавания).');
              const eventsText = videoEngine.formatAudioEvents(mediaRes?.audioEvents);
              if (eventsText) parts.push(`Звуковая обстановка и эффекты (музыка/SFX/смех/стоны):\n${eventsText}`);
              extractedBlocks.push(parts.join('\n'));
            } else {
              const { text: docText } = await extractDocumentText(tmpFile, { maxChars: 6000 });
              extractedBlocks.push(docText
                ? `[Вложение: ${safeName}]\n${docText}`
                : `[Вложение: ${safeName} (${mime || 'файл'}, ${sizeMb} МБ) — прочитать содержимое не могу]`);
            }
          } catch { extractedBlocks.push(`[Вложение: ${safeName} — не открылось]`); } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
          }
        }
        const flags = parsePromptFlags(rawText, body);
        if (body.model !== undefined && !isValidPhoneModelKey(body.model)) {
          return this.send(res, 400, { error: 'Выбранная модель недоступна на ПК.' });
        }
        flags.requestedModel = body.model;
        if (process.argv.includes('--dev') && process.env.CAPRI_BENCH_MODELS === '1' && body.benchPolicy && typeof body.benchPolicy === 'object') {
          flags.benchPolicy = body.benchPolicy;
        }
        if (body.effort !== undefined) {
          if (typeof body.effort !== 'string' || body.effort.length > 24) {
            return this.send(res, 400, { error: 'Некорректное усилие размышлений.' });
          }
          flags.effort = body.effort.trim();
        }
        if (flags.text.startsWith('/')) {
          const parsedSlash = parseSlashInput(flags.text, this.slashEngine().registry());
          if (parsedSlash.chain.length > 0) {
            const isolatedMode = flags.ephemeral || flags.privateMode || flags.localOnly;
            const blockedCloud = isolatedMode ? parsedSlash.chain.find((c) => c.cloudOnly) : null;
            if (blockedCloud) {
              return this.send(res, 403, { error: `Команда ${blockedCloud.slash} недоступна в изолированном режиме.` });
            }
            const built = buildChainPrompt({
              chain: parsedSlash.chain,
              remainder: parsedSlash.remainder,
              state: this.slashEngine().getState(),
              mode: body.mode || 'chat',
              skipSkillHints: Boolean(this.skillsEngine()),
            });
            for (const sk of built.skills) {
              if (!flags.skills.includes(sk)) flags.skills.push(sk);
            }
            if (built.systemHint) flags.slashSystemHint = built.systemHint;
            if (built.btw) flags.btw = true;
            if (built.deepResearch) flags.deepResearch = true;
            if (built.draw) flags.forceDraw = true;
            flags.text = built.text;
          }
        }
        if (body.btw === true) flags.btw = true;
        if (body.history !== undefined) {
          // your messages stay within 24 000 characters; her own replies may be far longer (a local model with a
          // 128-256K window writes whole files), and the next turn must still carry them
          if (!Array.isArray(body.history) || body.history.length > MAX_CHAT_HISTORY_ROWS || body.history.some((row) =>
            !row || !['user', 'assistant'].includes(row.role) || typeof row.content !== 'string'
            || row.content.length > (row.role === 'assistant' ? MAX_HISTORY_REPLY_CHARS : 24000))) {
            return this.send(res, 400, { error: 'Некорректная история разговора.' });
          }
          flags.history = body.history.map(({ role, content }) => ({ role, content }));
        }
        flags.images = images;
        if (extractedBlocks.length) {
          const attachmentText = extractedBlocks.join('\n\n').slice(0, 12000);
          flags.text = flags.text
            ? `${flags.text}\n\n${attachmentText}`
            : `Проанализируй прикреплённые файлы.\n\n${attachmentText}`;
        }
        if (!flags.text && !images.length) return this.send(res, 400, { error: 'empty' });
        if (!flags.text) flags.text = imagePrompt;
        if (body.privateChatId !== undefined) {
          // a message from a private chat is private, whatever mode flag an older chat reopened from the drawer
          // carries (2026-11-30: such a chat got only "Некорректный идентификатор" and no answer at all)
          if (flags.ephemeral) return this.send(res, 400, { error: 'Временный чат не сохраняется в приватный Vault.' });
          flags.privateMode = true;
          if (!this.d.savePrivateChat) return this.send(res, 503, { error: 'Приватный Vault недоступен.' });
          const chatId = typeof body.privateChatId === 'string' ? body.privateChatId.trim().toLowerCase() : '';
          if (RESEARCH_ID.test(chatId)) flags.privateChatId = chatId;
          else flags.privateSaveError = 'Этот приватный чат не сохраняется в Vault: у него старый идентификатор. Начни новый приватный чат.';
        }
        if (body.privateUserText !== undefined) {
          if (typeof body.privateUserText !== 'string' || body.privateUserText.length > 24000) {
            return this.send(res, 400, { error: 'Некорректный текст приватного чата.' });
          }
          flags.privateUserText = body.privateUserText.replace(/\u0000/g, '');
        }
        const requestId = body.requestId;
        if (requestId !== undefined && (typeof requestId !== 'string' || !RESEARCH_ID.test(requestId))) {
          return this.send(res, 400, { error: 'Некорректный идентификатор сообщения.' });
        }
        const isolated = flags.ephemeral || flags.privateMode || flags.localOnly;
        let entry = null;
        let ttl;
        if (requestId) {
          const owner = crypto.createHash('sha256').update(got).digest('hex');
          const fingerprint = crypto.createHmac('sha256', got).update(JSON.stringify(body)).digest('hex');
          const previous = this.chatRequests.get(requestId);
          if (previous) {
            if (previous.owner !== owner) return this.send(res, 404, { error: 'Запрос не найден.' });
            if (previous.fingerprint !== null && previous.fingerprint !== fingerprint) {
              return this.send(res, 409, { error: 'Этот идентификатор уже используется для другого запроса.' });
            }
            const result = await previous.result;
            if (!res.destroyed) return this.send(res, 200, result);
            return;
          }
          if (!this.freeChatRequestSlot()) return this.send(res, 503, { error: 'ПК занят. Повтори отправку позже.' });
          ttl = isolated || this.d.externalBlocked?.(flags.text) ? ISOLATED_CHAT_REQUEST_TTL_MS : CHAT_REQUEST_TTL_MS;
          entry = { owner, fingerprint, state: 'queued', abort: new AbortController(), timer: null, result: null };
          this.chatRequests.set(requestId, entry);
        }
        const wantsStream = body.stream === true || /\btext\/event-stream\b/i.test(req.headers.accept || '');
        let chatKeepAlive = null;
        if (wantsStream) {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive',
          });
          chatKeepAlive = setInterval(() => {
            if (!res.destroyed && !res.writableEnded) res.write(': keepalive\n\n');
          }, 8000);
          chatKeepAlive.unref?.();
          let streamHold = '';
          let toolTagDetected = false;
          const sendSse = (obj) => {
            if (!res.destroyed && !res.writableEnded) res.write(`data: ${JSON.stringify(obj)}\n\n`);
          };
          flags.onDelta = (piece) => {
            if (!piece || toolTagDetected) return;
            streamHold += piece;
            if (streamHold.length < 10) {
              if ('[[use:'.startsWith(streamHold.trimStart())) return;
            }
            if (/\[\[use:/i.test(streamHold)) {
              toolTagDetected = true;
              streamHold = '';
              return;
            }
            sendSse({ type: 'delta', text: streamHold });
            streamHold = '';
          };
          flags.onThinking = (piece) => {
            if (!piece) return;
            sendSse({ type: 'thinking', text: String(piece) });
          };
          flags.onStreamReset = () => {
            streamHold = '';
            toolTagDetected = false;
          };
          // A red-line step asks on the phone itself: the question goes down this stream, the answer comes
          // back as POST /chat/confirm. Without a stream there is nobody to ask, and the harness says no.
          flags.askUser = ({ line, why } = {}, askSignal) => new Promise((resolve) => {
            const asks = (this.phoneAsks ||= new Map());
            const id = crypto.randomUUID();
            const finish = (answer) => {
              clearTimeout(timer);
              askSignal?.removeEventListener?.('abort', cancel);
              asks.delete(id);
              resolve(answer === 'yes' ? 'yes' : 'no');
            };
            const cancel = () => finish('no');
            const timer = setTimeout(cancel, PHONE_ASK_TIMEOUT_MS);
            if (askSignal?.aborted || res.destroyed || res.writableEnded) return cancel();
            askSignal?.addEventListener?.('abort', cancel, { once: true });
            asks.set(id, finish);
            sendSse({ type: 'confirm', id, line: String(line || ''), why: why ? String(why) : null });
          });
        }
        const signal = entry?.abort.signal;
        const activityRunId = requestId || (typeof body.activityId === 'string' && RESEARCH_ID.test(body.activityId) ? body.activityId : null);
        const privateActivity = isolated || Boolean(this.d.externalBlocked?.(flags.text));
        if (activityRunId) {
          this.journal.begin(activityRunId, { isolated: privateActivity });
          if (privateActivity) this.liveActivity.begin(activityRunId);
          const privateKeys = privateActivity ? new Map() : null;
          flags.onActivity = (event) => {
            let key = `local:${event.id || event.name}`;
            if (privateKeys) {
              if (!privateKeys.has(key)) privateKeys.set(key, `local:${privateKeys.size + 1}`);
              key = privateKeys.get(key);
            }
            const info = { agent: 'altair', group: 'local', ...event };
            this.journal.add(activityRunId, key, info);
            if (privateActivity) this.liveActivity.add(activityRunId, key, info);
          };
        }
        const finishActivity = (state) => {
          this.journal.finish(activityRunId, state);
          if (privateActivity) {
            this.liveActivity.finish(activityRunId, state);
            const live = this.liveActivity.turns.get(activityRunId);
            const scheduleCleanup = () => setTimeout(() => {
              if (this.liveActivity.turns.get(activityRunId) !== live) return;
              if (this.liveActivity.read(activityRunId)?.pending) return scheduleCleanup();
              this.liveActivity.turns.delete(activityRunId);
            }, 30_000).unref();
            scheduleCleanup(); // The phone does one last feed read after the reply (or while background runs).
          }
        };
        const turn = this.queue.then(() => {
          signal?.throwIfAborted();
          if (entry) entry.state = 'running';
          if (body.reset === true && flags.history === undefined && !isolated) this.turns = [];
          return this.turn(flags, body.voice === true, signal);
        });
        // Keep the queue independent of response data, including after the last recovery TTL.
        this.queue = turn.then(() => {}, () => {});
        let response = turn;
        if (entry) {
          response = turn.catch(() => ({ reply: 'Не удалось завершить запрос.', brain: 'error', pose: '' })).then((result) => {
            const stopped = signal.aborted;
            entry.state = stopped ? 'stopped' : result.brain === 'error' ? 'error' : 'complete';
            finishActivity(stopped ? 'stopped' : result.brain === 'error' ? 'failed' : 'done');
            entry.abort = null;
            this.expireChatRequest(requestId, entry, ttl);
            return stopped ? CHAT_STOPPED : result;
          });
          entry.result = response;
        } else if (activityRunId) {
          response = turn.then((result) => {
            finishActivity(result.brain === 'error' ? 'failed' : 'done');
            return result;
          }, (err) => {
            finishActivity('failed');
            throw err;
          });
        }
        let result;
        try {
          result = await response;
        } finally {
          if (chatKeepAlive) clearInterval(chatKeepAlive);
        }
        if (wantsStream) {
          if (!res.destroyed && !res.writableEnded) {
            res.write(`data: ${JSON.stringify({ type: 'done', ...result })}\n\n`);
            res.end();
          }
          return;
        }
        if (!res.destroyed) return this.send(res, 200, result);
        return;
      }
      if (req.method === 'GET' && url.pathname === '/agents') {
        const data = (await this.d.agentsList?.()) || { agents: [] };
        const contextLimits = data.contextLimits || (typeof this.d.contextLimits === 'function' ? this.d.contextLimits() : getContextLimits());
        return this.send(res, 200, { ...data, contextLimits });
      }
      if (req.method === 'GET' && url.pathname === '/agents/sessions') {
        const agent = url.searchParams.get('agent') || '';
        const list = await this.d.agentSessions?.(agent);
        return this.send(res, 200, list || []);
      }
      // archive / bin / restore / purge from the phone; the PC's list is the truth (chat-trash.js)
      if (req.method === 'POST' && url.pathname === '/chats/state') {
        const body = await this.readJson(req);
        try {
          return this.send(res, 200, await this.d.chatState?.({ id: body.id, state: body.state, kind: body.kind }));
        } catch (err) {
          return this.send(res, 409, { error: err.message });
        }
      }
      if (req.method === 'GET' && url.pathname === '/chats/trash') {
        return this.send(res, 200, (await this.d.chatTrash?.()) || []);
      }
      if (req.method === 'POST' && url.pathname === '/agents/sessions') {
        const body = await this.readJson(req);
        const id = await this.d.agentCreate?.(body.agent);
        return this.send(res, 200, { id });
      }
      if (req.method === 'GET' && url.pathname === '/agents/session') {
        const id = url.searchParams.get('id') || '';
        const history = await this.d.agentHistory?.(id);
        const pending = Boolean(await this.d.agentPending?.(id));
        return this.send(res, 200, { id, messages: history || [], pending });
      }
      if (req.method === 'GET' && url.pathname === '/agents/export') {
        const id = url.searchParams.get('id') || '';
        const format = url.searchParams.get('format') || 'md';
        const out = await this.d.agentExport?.({ id, format });
        if (!out) return this.send(res, 404, { ok: false, error: 'Сессия не найдена.' });
        return this.send(res, 200, out);
      }
      if (req.method === 'POST' && url.pathname === '/agents/send') {
        const body = await this.readJson(req, MAX_BODY * 4 + Math.ceil(MAX_UPLOAD_TOTAL_BYTES / 3) * 4);
        const rawText = typeof body.text === 'string' ? body.text : '';
        if (body.useVault !== undefined && typeof body.useVault !== 'boolean') {
          return this.send(res, 400, { ok: false, error: 'Некорректный режим чата.' });
        }
        if (body.ephemeral === true || body.privateMode === true || body.localOnly === true
            || body.mode === 'private' || body.mode === 'nsfw' || body.mode === 'tor' || body.source === 'tor'
            || /\[VAULT_LOCAL_ONLY\]|\[NO_MEMORY\]/i.test(rawText)) {
          return this.send(res, 403, { ok: false, error: 'Облачные модели недоступны в этом режиме.' });
        }
        if (body.history !== undefined) {
          if (!Array.isArray(body.history) || body.history.length > MAX_CHAT_HISTORY_ROWS || body.history.some((row) =>
            !row || !['user', 'assistant'].includes(row.role) || typeof row.content !== 'string'
            || !row.content.trim() || row.content.length > 24000
            || row.ephemeral === true || row.private === true || row.privateMode === true || row.localOnly === true
            || row.mode === 'private' || row.mode === 'nsfw' || row.mode === 'tor' || row.source === 'tor' || row.tor === true
            || /\[VAULT_LOCAL_ONLY\]|\[NO_MEMORY\]/i.test(row.content))) {
            return this.send(res, 400, { ok: false, error: 'Некорректная история разговора.' });
          }
        }
        if (this.d.externalBlocked?.(rawText)
            || (Array.isArray(body.history) && body.history.some((row) => this.d.externalBlocked?.(String(row?.content || ''))))) {
          return this.send(res, 403, { ok: false, error: 'Облачные модели недоступны для этого запроса.' });
        }
        let sendPayload = { ...body, quotaScope: undefined, notifyActivity: undefined, useVault: body.useVault !== false };
        if (rawText.trim().startsWith('/')) {
          const parsedSlash = parseSlashInput(rawText, this.slashEngine().registry());
          if (parsedSlash.chain.length > 0) {
            const built = buildChainPrompt({
              chain: parsedSlash.chain,
              remainder: parsedSlash.remainder,
              state: this.slashEngine().getState(body.id),
              mode: 'agent',
              skipSkillHints: Boolean(this.skillsEngine()),
            });
            const finalPrompt = built.systemHint
              ? `[Указания режима:\n${built.systemHint}]\n\n${built.text}`
              : built.text;
            sendPayload = {
              ...sendPayload,
              text: finalPrompt,
              ...(built.skills.length && { skills: built.skills }),
              ...(built.btw && { btw: true }),
            };
          }
        }
        const wantsAgentStream = body.stream === true || /\btext\/event-stream\b/i.test(req.headers.accept || '');
        let keepAlive = null;
        if (wantsAgentStream) {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive',
          });
          keepAlive = setInterval(() => {
            if (!res.destroyed && !res.writableEnded) res.write(': keepalive\n\n');
          }, 8000);
          keepAlive.unref?.();
          sendPayload.onDelta = (piece) => {
            if (piece && !res.destroyed && !res.writableEnded) {
              res.write(`data: ${JSON.stringify({ type: 'delta', text: String(piece) })}\n\n`);
            }
          };
        }
        const activityId = typeof body.activityId === 'string' && RESEARCH_ID.test(body.activityId) ? body.activityId : null;
        if (activityId) {
          this.journal.begin(activityId);
          sendPayload.notifyActivity = ({ runId, agent, model, event }) => this.journal.add(activityId,
            `${runId}:${event.kind === 'turn' ? 'turn' : event.id}`, { ...event, agent, model, group: this.d.quotaGroup?.(agent, model) });
        }
        delete sendPayload.activityId;
        let result;
        let sendErr = null;
        try {
          result = await this.d.agentSend?.(sendPayload);
        } catch (err) {
          sendErr = err;
        } finally {
          if (keepAlive) clearInterval(keepAlive);
          if (activityId) this.journal.finish(activityId, (sendErr || result?.ok === false) ? 'failed' : result?.stopped ? 'stopped' : 'done');
        }
        if (sendErr) {
          const payload = { ok: false, error: sendErr.message || 'Ошибка выполнения запроса.' };
          if (wantsAgentStream) {
            if (!res.destroyed && !res.writableEnded) {
              res.write(`data: ${JSON.stringify({ type: 'done', ...payload })}\n\n`);
              res.end();
            }
            return;
          }
          return this.send(res, sendErr.status || 400, payload);
        }
        if (wantsAgentStream) {
          if (!res.destroyed && !res.writableEnded) {
            res.write(`data: ${JSON.stringify({ type: 'done', ...(result || { ok: false }) })}\n\n`);
            res.end();
          }
          return;
        }
        return this.send(res, 200, result || { ok: false });
      }
      if (req.method === 'POST' && url.pathname === '/agents/stop') {
        const body = await this.readJson(req);
        await this.d.agentStop?.(body.id);
        return this.send(res, 200, { ok: true });
      }
      if (req.method === 'GET' && url.pathname === '/agents/quota') {
        const agent = url.searchParams.get('agent') || '';
        const model = url.searchParams.get('model') || '';
        const refresh = url.searchParams.get('refresh') === 'true';
        const q = await this.d.agentQuota?.({ agent, model, refresh });
        return this.send(res, 200, q || {});
      }
      if (req.method === 'GET' && url.pathname === '/quotas/activity') {
        return this.send(res, 200, { groups: this.d.quotaActivity?.() || [] });
      }
      if (req.method === 'GET' && url.pathname === '/quotas') {
        const quotas = url.searchParams.get('refresh') === 'true'
          ? await this.d.quotaRefresh?.() : this.d.quotaSnapshot?.();
        return this.send(res, 200, quotas || { groups: [] });
      }
      if (req.method === 'GET' && url.pathname === '/claude/auth') {
        return this.send(res, 200, this.d.claudeAuthStatus?.() || { primaryMode: 'none' });
      }
      if (req.method === 'POST' && url.pathname === '/claude/auth') {
        const body = await this.readJson(req);
        if (body.action === 'setup-token' || body.action === 'login') {
          return this.send(res, 200, this.d.claudeLaunchAuth?.(body.action) || { ok: false });
        }
        if (body.action === 'web-signin') {
          await this.d.claudeWebSignIn?.();
          return this.send(res, 200, { ok: true });
        }
        if (body.action === 'refresh') {
          const quotas = await this.d.quotaRefresh?.();
          return this.send(res, 200, { ok: true, auth: this.d.claudeAuthStatus?.(), quotas });
        }
        const status = this.d.claudeSetAuth?.({
          ...(body.claudeOauth !== undefined && { claudeOauth: body.claudeOauth }),
          ...(body.anthropic !== undefined && { anthropic: body.anthropic }),
        });
        return this.send(res, 200, { ok: true, auth: status });
      }
      if (req.method === 'POST' && url.pathname === '/agents/artifact') {
        const body = await this.readJson(req);
        const result = await this.d.agentArtifactAction?.(body);
        return this.send(res, 200, result || { ok: false });
      }
      if (req.method === 'GET' && url.pathname === '/agents/artifact') {
        const id = url.searchParams.get('id') || '';
        const run = url.searchParams.get('run') || '';
        const name = url.searchParams.get('name') || '';
        const file = await this.d.agentArtifact?.({ id, run, name });
        if (!file || !fs.existsSync(file)) return this.send(res, 404, { error: 'file not found' });
        const buf = fs.readFileSync(file);
        res.writeHead(200, { 'content-type': mimeFor(name), 'content-length': buf.length });
        return res.end(buf);
      }
      return this.send(res, 404, { error: 'not found' });
    } catch (err) {
      const status = err.status || 400;
      if (status >= 500) console.warn('[altair] phone bridge:', err.message);
      if (!res.headersSent) this.send(res, status, { error: err.message || 'error' });
    }
  }

  /** Extract images, video storyboards+transcripts, and document text from call turn attachments (`body.images` + `body.files`). */
  async extractCallTurnMedia(body = {}, session = null) {
    const explicitImages = Array.isArray(body.images)
      ? body.images.slice(0, 6).map((im) => ({
        dataBase64: String(im?.dataBase64 || im?.data || (typeof im === 'string' ? im : '')).replace(/^data:[^;]+;base64,/i, '').replace(/\s+/g, ''),
        mime: im?.mime || 'image/jpeg',
      })).filter((im) => im.dataBase64)
      : [];
    const extractedBlocks = [];
    const files = Array.isArray(body.files) ? body.files : [];
    for (const f of files.slice(0, MAX_CHAT_FILES + MAX_CHAT_IMAGES)) {
      if (!f || typeof f.data !== 'string' || !f.data) continue;
      const mime = String(f.mime || '');
      const cleanB64 = String(f.data).replace(/^data:[^;]+;base64,/i, '').replace(/\s+/g, '');
      if (mime.startsWith('image/')) {
        if (cleanB64 && explicitImages.length < MAX_CHAT_IMAGES) {
          explicitImages.push({ dataBase64: cleanB64, mime });
        }
        continue;
      }
      const safeName = path.basename(String(f.name || 'file')).replace(/[<>|"\x00-\x1f?*\\/]/g, '_');
      if (!safeName) continue;
      const bytes = Buffer.from(cleanB64, 'base64');
      const sizeMb = (bytes.length / 1048576).toFixed(1);
      if (!bytes.length || bytes.length > MAX_CHAT_FILE_BYTES) {
        extractedBlocks.push(`[Вложение: ${safeName} (${mime || 'файл'}, ${sizeMb} МБ) — слишком большое, не разбирала]`);
        continue;
      }
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'capri-call-att-'));
      const tmpFile = path.join(tmpDir, safeName);
      try {
        fs.writeFileSync(tmpFile, bytes);
        const isAudio = AUDIO_RE.test(mime) || AUDIO_RE.test(safeName);
        const isVideo = !isAudio && (VIDEO_RE.test(mime) || VIDEO_RE.test(safeName));
        if (isAudio || isVideo) {
          const parts = [`[Вложение: ${safeName} (${isVideo ? 'видео' : 'аудио'}, ${sizeMb} МБ)]`];
          const customTrans = typeof this.d.transcribeMedia === 'function';
          const identifyAllowed = !session?.isolated && !['private', 'nsfw', 'tor'].includes(String(session?.mode || ''));
          const mediaRes = typeof this.d.analyzeVideo === 'function'
            ? await this.d.analyzeVideo(tmpFile, { audioOnly: isAudio, skipWhisper: customTrans, identifyAllowed }).catch(() => null)
            : await videoEngine.analyzeLocalMedia(tmpFile, { audioOnly: isAudio, skipWhisper: customTrans }).catch(() => null);
          if (isVideo && explicitImages.length < MAX_CHAT_IMAGES) {
            let sheets = Array.isArray(mediaRes?.sheetsBase64) && mediaRes.sheetsBase64.length
              ? mediaRes.sheetsBase64.slice(0, MAX_CHAT_IMAGES - explicitImages.length)
              : [];
            if (!sheets.length) sheets = await videoStills(tmpFile, Math.min(3, MAX_CHAT_IMAGES - explicitImages.length));
            for (const s of sheets) {
              if (s) explicitImages.push({ dataBase64: String(s).replace(/^data:[^;]+;base64,/i, '').replace(/\s+/g, ''), mime: 'image/jpeg' });
            }
            if (sheets.length) {
              const labels = Array.isArray(mediaRes?.sheetLabels) && mediaRes.sheetLabels.length
                ? mediaRes.sheetLabels.join('; ')
                : 'начало, середина, конец';
              parts.push(`Контакт-листы кадров видео (${labels}) приложены картинками.`);
            }
          }
          const tr = customTrans ? await this.d.transcribeMedia(tmpFile).catch(() => null) : null;
          const speechText = (tr?.ok && tr.text) ? String(tr.text) : (mediaRes?.transcript || '');
          if (speechText) {
            const fit = videoEngine.fitTranscript(speechText, 4000);
            parts.push(`Расшифровка речи:\n${fit.text}`);
          }
          const eventsText = videoEngine.formatAudioEvents(mediaRes?.audioEvents);
          if (eventsText) parts.push(`Звуковая обстановка:\n${eventsText}`);
          extractedBlocks.push(parts.join('\n'));
        } else {
          const { text: docText } = await extractDocumentText(tmpFile, { maxChars: 6000 });
          extractedBlocks.push(docText ? `[Вложение: ${safeName}]\n${docText}` : `[Вложение: ${safeName} (${mime || 'файл'})]`);
        }
      } catch {
        extractedBlocks.push(`[Вложение: ${safeName} — не удалось прочитать]`);
      } finally {
        try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
      }
    }
    return { explicitImages, extractedBlocks };
  }

  /** In-process call turn runner for Desktop IPC (streams text/activity/audio bytes directly without HTTP). */
  async runCallTurn(body = {}, { signal = null, onEvent = () => {} } = {}) {
    const session = this.callEngine.get(body.callId);
    if (!session || session.endedAt) return { ok: false, error: 'Звонок не активен.' };

    const rawText = String(body.text || '').trim().slice(0, 12000);
    const activeModel = body.model !== undefined ? String(body.model || 'auto') : session.model;
    const activeEffort = body.effort !== undefined ? body.effort : session.effort;
    const speakerMuted = body.speakerMuted !== undefined ? Boolean(body.speakerMuted) : session.speakerMuted;
    const useCloud = isCloudCallModel(activeModel);

    if (useCloud && (session.isolated || this.d.externalBlocked?.(rawText))) {
      return { ok: false, error: 'Облачные модели недоступны в изолированном режиме.' };
    }
    this.callEngine.updateControls(session.id, { model: activeModel, effort: activeEffort, speakerMuted });

    const { explicitImages, extractedBlocks } = await this.extractCallTurnMedia(body, session);
    const text = extractedBlocks.length
      ? `${rawText ? `${rawText}\n\n` : ''}${extractedBlocks.join('\n\n')}`.slice(0, 16000)
      : rawText;
    const ringFrames = body.skipFrames === true
      ? []
      : this.callEngine.selectFramesForTurn(session.id, {
        userText: text,
        includeHistory: body.includeHistoryFrames === true,
      });
    const allImages = [...ringFrames, ...explicitImages].slice(0, 6);
    const imageB64List = allImages.map((im) => (typeof im === 'string' ? im : im?.dataBase64 || '')).filter(Boolean);
    if (!text && !imageB64List.length) return { ok: false, error: 'Пустой запрос.' };

    const abort = new AbortController();
    if (signal) signal.addEventListener('abort', () => abort.abort(), { once: true });

    // calls speak with Qwen's own stresses only: no RUAccent, no fixes dictionary (Danyal by ear, 21.12)
    const voiceCfg = { ...(typeof this.d.voiceConfig === 'function' ? this.d.voiceConfig() : {}), accentMode: CALL_ACCENT_MODE };
    let fillerTimer = null;
    let fillerSent = false;
    let firstSpeechEmitted = false;
    const toolsUsed = [];
    const activitySteps = new Map();
    const recordActivityStep = (entry) => {
      if (!entry || typeof entry !== 'object') return false;
      const toolName = entry.detail?.tool || entry.tool
        || (typeof entry.id === 'string' && entry.id.startsWith('tool-') ? (entry.label || entry.name) : null)
        || (['tool', 'connector', 'web', 'terminal', 'docker', 'file', 'media'].includes(entry.kind) ? (entry.label || entry.name || entry.kind) : null);
      if (!toolName) return false;
      if (!toolsUsed.includes(toolName)) toolsUsed.push(toolName);
      const key = entry.id || `${toolName}-${activitySteps.size}`;
      activitySteps.set(key, {
        id: key,
        tool: toolName,
        label: entry.label || entry.name || toolName,
        state: entry.state || 'running',
        target: entry.detail?.target || entry.detail?.input || '',
      });
      return true;
    };

    const cancelFiller = () => {
      if (fillerTimer) { clearTimeout(fillerTimer); fillerTimer = null; }
    };

    const triggerFiller = async (kind) => {
      if (speakerMuted || fillerSent || firstSpeechEmitted || abort.signal.aborted) return;
      fillerSent = true;
      cancelFiller();
      try {
        const f = await voiceStream.pickFillerMp3(voiceCfg, { kind });
        if (!f || abort.signal.aborted || firstSpeechEmitted) return;
        onEvent({
          callId: session.id,
          type: 'audio',
          data: { index: -1, text: f.text, slot: f.slot, isFiller: true },
          bytes: f.mp3,
        });
      } catch {}
    };

    const armFillerTimer = (kind) => {
      if (speakerMuted || fillerSent || firstSpeechEmitted || fillerTimer) return;
      fillerTimer = setTimeout(() => { void triggerFiller(kind); }, voiceStream.FILLER_DELAY_MS);
      fillerTimer.unref?.();
    };

    const synthSentence = typeof this.d.synthCallSentence === 'function' ? this.d.synthCallSentence : null;
    const vStream = speakerMuted
      ? null
      : voiceStream.createVoiceStream({
        voice: voiceCfg,
        branch: session.branch,
        mode: session.mode,
        signal: abort.signal,
        ...(synthSentence && { synthSentence }),
        onTextDelta: (cleanPiece) => onEvent({ callId: session.id, type: 'delta', data: { delta: cleanPiece } }),
        onChunk: async (chunk) => {
          firstSpeechEmitted = true;
          cancelFiller();
          onEvent({
            callId: session.id,
            type: 'audio',
            data: {
              index: chunk.index,
              text: chunk.text,
              preset: chunk.preset,
              reaction: chunk.reaction,
              isFiller: false,
            },
            bytes: chunk.mp3,
          });
        },
      });

    this.callEngine.attachActiveTurn(session.id, abort, vStream);

    const onDelta = (delta) => {
      if (abort.signal.aborted) return;
      if (vStream) vStream.pushDelta(delta);
      else onEvent({ callId: session.id, type: 'delta', data: { delta } });
    };
    const onThinking = (delta) => {
      if (abort.signal.aborted) return;
      onEvent({ callId: session.id, type: 'thinking', data: { delta } });
      armFillerTimer('thinking');
    };
    const onActivity = (entry) => {
      if (abort.signal.aborted) return;
      if (recordActivityStep(entry)) {
        onEvent({ callId: session.id, type: 'activity', data: entry });
        armFillerTimer('tool');
      }
    };

    try {
      let result = null;
      let isAgentTurn = false;
      if (useCloud && typeof this.d.agentSend === 'function') {
        isAgentTurn = true;
        armFillerTimer('tool');
        const agentProvider = activeModel.split(/[:/\s-]/)[0].toLowerCase();
        const agentRes = await this.d.agentSend({
          id: body.agentSessionId || session.agentSessionId || session.id,
          agent: agentProvider,
          model: activeModel,
          effort: activeEffort,
          text: text || 'Посмотри на прикреплённые кадры и объясни, что происходит.',
          images: allImages,
          history: session.history,
          signal: abort.signal,
          notifyActivity: onActivity,
          onDelta,
        });
        const replyText = String(agentRes?.text || agentRes?.reply || '').trim();
        if (replyText && !firstSpeechEmitted) vStream?.pushDelta(replyText);
        result = {
          reply: replyText || 'Готово.',
          brain: activeModel,
          artifacts: agentRes?.artifacts || [],
          links: agentRes?.links || [],
        };
      } else {
        const flags = parsePromptFlags(text || 'Посмотри на кадры и скажи, что видишь.', {
          mode: session.mode,
          privateMode: session.privateMode,
          ephemeral: session.ephemeral,
        });
        if (activeModel && activeModel !== 'auto') flags.requestedModel = activeModel;
        if (activeEffort !== undefined && activeEffort !== null) flags.effort = activeEffort;
        flags.images = imageB64List;
        flags.history = session.history;
        flags.voice = true;
        flags.liveCall = true;
        flags._rawVoiceStream = Boolean(vStream);
        flags.onDelta = onDelta;
        flags.onThinking = onThinking;
        flags.onActivity = onActivity;
        result = await this.reply(flags, abort.signal);
      }

      cancelFiller();
      const streamSummary = vStream ? await vStream.finish() : { chunksCount: 0, preset: null, reaction: null, aborted: abort.signal.aborted };
      const interrupted = abort.signal.aborted || streamSummary.aborted;
      const cleanReply = voicePresets.stripVoiceTags(result?.reply || '');
      const recorded = this.callEngine.recordTurn(session.id, {
        userText: text,
        assistantText: cleanReply,
        model: result?.brain || activeModel,
        effort: activeEffort,
        preset: result?.voicePreset || streamSummary.preset,
        reaction: result?.voiceReaction || streamSummary.reaction,
        tools: toolsUsed,
        artifacts: result?.artifacts || [],
        image: result?.image || null,
        connectors: result?.connectors || [],
        links: result?.links || [],
        isAgent: isAgentTurn,
        interrupted,
        hadFrames: allImages.length,
      });

      // Persist harness/tool turns into chats.json immediately so the chat exists & shows tool work
      let persistedInChat = false;
      const stepsList = [...activitySteps.values()];
      if (recorded?.showInChat && !session.isolated && !interrupted) {
        const savedId = this.d.log?.({
          said: text,
          answer: cleanReply,
          ...(result?.thinking && { thinking: result.thinking }),
          ...(stepsList.length && { toolSteps: stepsList }),
          model: result?.brain || activeModel,
          via: session.source === 'desktop' ? 'desktop' : 'phone',
          chatId: session.chatId || '',
        });
        if (savedId) {
          persistedInChat = true;
          if (!session.chatId) session.chatId = savedId;
        }
      }

      const payload = {
        ok: true,
        callId: session.id,
        reply: cleanReply,
        brain: result?.brain || activeModel,
        ...(result?.thinking && { thinking: result.thinking }),
        preset: recorded?.preset || null,
        reaction: recorded?.reaction || null,
        showInChat: Boolean(recorded?.showInChat),
        persisted: persistedInChat,
        tools: toolsUsed,
        steps: stepsList,
        ...(result?.artifacts?.length && { artifacts: result.artifacts }),
        ...(result?.image && { image: `/gallery/${result.image}` }),
        ...(result?.links?.length && { links: result.links }),
        ...(result?.connectors?.length && { connectors: result.connectors }),
        interrupted,
      };
      onEvent({ callId: session.id, type: 'done', data: payload });
      return payload;
    } catch (err) {
      cancelFiller();
      vStream?.abort();
      const isAbort = abort.signal.aborted || err?.name === 'AbortError';
      if (isAbort) {
        this.callEngine.recordTurn(session.id, {
          userText: text,
          assistantText: '',
          model: activeModel,
          interrupted: true,
          hadFrames: allImages.length,
        });
      }
      return { ok: false, interrupted: isAbort, error: isAbort ? 'Прервано пользователем.' : (err?.message || 'Ошибка звонка.') };
    } finally {
      this.callEngine.clearActiveTurn(session.id, abort);
    }
  }

  async handleCallTurn(req, res, body = {}) {
    const session = this.callEngine.get(body.callId);
    if (!session || session.endedAt) return this.send(res, 404, { ok: false, error: 'Звонок не активен.' });

    const rawText = String(body.text || '').trim().slice(0, 12000);
    const activeModel = body.model !== undefined ? String(body.model || 'auto') : session.model;
    const activeEffort = body.effort !== undefined ? body.effort : session.effort;
    const speakerMuted = body.speakerMuted !== undefined ? Boolean(body.speakerMuted) : session.speakerMuted;
    const useCloud = isCloudCallModel(activeModel);

    if (useCloud && (session.isolated || this.d.externalBlocked?.(rawText))) {
      return this.send(res, 403, { ok: false, error: 'Облачные модели недоступны в изолированном режиме.' });
    }
    this.callEngine.updateControls(session.id, { model: activeModel, effort: activeEffort, speakerMuted });

    const { explicitImages, extractedBlocks } = await this.extractCallTurnMedia(body, session);
    const text = extractedBlocks.length
      ? `${rawText ? `${rawText}\n\n` : ''}${extractedBlocks.join('\n\n')}`.slice(0, 16000)
      : rawText;
    const ringFrames = body.skipFrames === true
      ? []
      : this.callEngine.selectFramesForTurn(session.id, {
        userText: text,
        includeHistory: body.includeHistoryFrames === true,
      });
    const allImages = [...ringFrames, ...explicitImages].slice(0, 6);
    const imageB64List = allImages.map((im) => (typeof im === 'string' ? im : im?.dataBase64 || '')).filter(Boolean);
    if (!text && !imageB64List.length) return this.send(res, 400, { ok: false, error: 'Пустой запрос.' });

    const wantsStream = body.stream === true || /\btext\/event-stream\b/i.test(req.headers.accept || '');
    const inlineAudio = wantsStream && body.inlineAudio === true;
    // one continuous stream instead of MP3 pieces (2026-12-21): the phone lists what it can play, the PC picks
    // (callAudioFormat: 'opus' | 'pcm' | 'mp3' — pcm is the uncompressed reference for the measure)
    const canPlay = Array.isArray(body.audioFormats) ? body.audioFormats : [];
    const wanted = typeof this.d.callAudioFormat === 'function' ? this.d.callAudioFormat() : 'opus';
    const streamFormat = inlineAudio && ['opus', 'pcm'].includes(wanted) && canPlay.includes(wanted) ? wanted : null;
    let opus = null;
    let pcmSent = false;
    const packOpus = (pkts) => Buffer.concat(pkts.flatMap((p) => { const h = Buffer.alloc(2); h.writeUInt16LE(p.length); return [h, p]; }));
    let keepAlive = null;
    const emit = (event, payload) => {
      if (!wantsStream || res.destroyed || res.writableEnded) return;
      try { res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`); } catch {}
    };
    if (wantsStream) {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      keepAlive = setInterval(() => {
        if (!res.destroyed && !res.writableEnded) {
          try { res.write(': ping\n\n'); } catch {}
        }
      }, 15000);
    }

    const abort = new AbortController();
    req.on('close', () => {
      if (!res.writableEnded) abort.abort();
    });

    // calls speak with Qwen's own stresses only: no RUAccent, no fixes dictionary (Danyal by ear, 21.12)
    const voiceCfg = { ...(typeof this.d.voiceConfig === 'function' ? this.d.voiceConfig() : {}), accentMode: CALL_ACCENT_MODE };
    const audioChunks = [];
    let fillerTimer = null;
    let fillerSent = false;
    let firstSpeechEmitted = false;
    const toolsUsed = [];
    const activitySteps = new Map();
    const recordActivityStep = (entry) => {
      if (!entry || typeof entry !== 'object') return false;
      const toolName = entry.detail?.tool || entry.tool
        || (typeof entry.id === 'string' && entry.id.startsWith('tool-') ? (entry.label || entry.name) : null)
        || (['tool', 'connector', 'web', 'terminal', 'docker', 'file', 'media'].includes(entry.kind) ? (entry.label || entry.name || entry.kind) : null);
      if (!toolName) return false;
      if (!toolsUsed.includes(toolName)) toolsUsed.push(toolName);
      const key = entry.id || `${toolName}-${activitySteps.size}`;
      activitySteps.set(key, {
        id: key,
        tool: toolName,
        label: entry.label || entry.name || toolName,
        state: entry.state || 'running',
        target: entry.detail?.target || entry.detail?.input || '',
      });
      return true;
    };

    const cancelFiller = () => {
      if (fillerTimer) { clearTimeout(fillerTimer); fillerTimer = null; }
    };

    const storeAudio = (mp3) => {
      const id = `${crypto.randomUUID().replace(/-/g, '')}.mp3`;
      this.audio.set(id, { data: mp3, at: Date.now() });
      this.pruneAudio();
      return `/audio/${id}`;
    };

    const triggerFiller = async (kind) => {
      if (speakerMuted || fillerSent || firstSpeechEmitted || abort.signal.aborted) return;
      fillerSent = true;
      cancelFiller();
      try {
        const f = await voiceStream.pickFillerMp3(voiceCfg, { kind });
        if (!f || abort.signal.aborted || firstSpeechEmitted) return;
        const audioUrl = storeAudio(f.mp3);
        const chunkMeta = { index: -1, url: audioUrl, text: f.text, slot: f.slot, isFiller: true };
        audioChunks.push(chunkMeta);
        emit('audio', inlineAudio ? { ...chunkMeta, b64: Buffer.from(f.mp3).toString('base64') } : chunkMeta);
      } catch {}
    };

    const armFillerTimer = (kind) => {
      // a filler is an MP3 piece: not mixed into a continuous stream
      if (speakerMuted || fillerSent || firstSpeechEmitted || fillerTimer || streamFormat) return;
      fillerTimer = setTimeout(() => { void triggerFiller(kind); }, voiceStream.FILLER_DELAY_MS);
      fillerTimer.unref?.();
    };

    const synthSentence = typeof this.d.synthCallSentence === 'function' && !streamFormat
      ? this.d.synthCallSentence
      : null;
    const onPcm = !streamFormat ? null : async (pcm) => {
      if (abort.signal.aborted) return;
      firstSpeechEmitted = true;
      cancelFiller();
      if (streamFormat === 'pcm') {
        pcmSent = true;
        emit('pcm', { b64: Buffer.from(pcm).toString('base64'), rate: 24000 });
        return;
      }
      if (!opus) {
        opus = createOpusStream({
          onHead: (h) => emit('opus-head', { b64: h.toString('base64'), rate: 24000 }),
          onPackets: (pkts) => { if (!abort.signal.aborted) emit('opus', { b64: packOpus(pkts).toString('base64') }); },
        });
      }
      opus.push(Buffer.from(pcm));
    };

    const vStream = speakerMuted
      ? null
      : voiceStream.createVoiceStream({
        voice: voiceCfg,
        branch: session.branch,
        mode: session.mode,
        signal: abort.signal,
        ...(synthSentence && { synthSentence }),
        ...(onPcm && { onPcm }),
        onTextDelta: (cleanPiece) => emit('delta', { delta: cleanPiece }),
        onChunk: async (chunk) => {
          firstSpeechEmitted = true;
          cancelFiller();
          const audioUrl = storeAudio(chunk.mp3);
          const meta = {
            index: chunk.index,
            url: audioUrl,
            text: chunk.text,
            preset: chunk.preset,
            reaction: chunk.reaction,
            isFiller: false,
          };
          audioChunks.push(meta);
          // inline: audio rides the open SSE stream, no GET per piece (over Tor each GET was a new stream)
          emit('audio', inlineAudio
            ? { ...meta, b64: Buffer.from(chunk.mp3).toString('base64'), ...(chunk.samples > 0 && { samples: chunk.samples }) }
            : meta);
        },
      });

    this.callEngine.attachActiveTurn(session.id, abort, vStream);

    const onDelta = (delta) => {
      if (abort.signal.aborted) return;
      if (vStream) vStream.pushDelta(delta);
      else emit('delta', { delta });
    };
    const onThinking = (delta) => {
      if (abort.signal.aborted) return;
      emit('thinking', { delta });
      armFillerTimer('thinking');
    };
    const onActivity = (entry) => {
      if (abort.signal.aborted) return;
      if (recordActivityStep(entry)) {
        emit('activity', entry);
        armFillerTimer('tool');
      }
    };

    try {
      let result = null;
      let isAgentTurn = false;
      if (useCloud && typeof this.d.agentSend === 'function') {
        isAgentTurn = true;
        armFillerTimer('tool');
        const agentProvider = activeModel.split(/[:/\s-]/)[0].toLowerCase();
        const agentRes = await this.d.agentSend({
          id: body.agentSessionId || session.agentSessionId || session.id,
          agent: agentProvider,
          model: activeModel,
          effort: activeEffort,
          text: text || 'Посмотри на прикреплённые кадры и объясни, что происходит.',
          images: allImages,
          history: session.history,
          signal: abort.signal,
          notifyActivity: onActivity,
          onDelta,
        });
        const replyText = String(agentRes?.text || agentRes?.reply || '').trim();
        if (replyText && !audioChunks.some((c) => !c.isFiller)) {
          vStream?.pushDelta(replyText);
        }
        result = {
          reply: replyText || 'Готово.',
          brain: activeModel,
          artifacts: agentRes?.artifacts || [],
          links: agentRes?.links || [],
        };
      } else {
        const flags = parsePromptFlags(text || 'Посмотри на кадры и скажи, что видишь.', {
          mode: session.mode,
          privateMode: session.privateMode,
          ephemeral: session.ephemeral,
        });
        if (activeModel && activeModel !== 'auto') flags.requestedModel = activeModel;
        if (activeEffort !== undefined && activeEffort !== null) flags.effort = activeEffort;
        flags.images = imageB64List;
        flags.history = session.history;
        flags.voice = true;
        flags.liveCall = true;
        flags._rawVoiceStream = Boolean(vStream);
        flags.onDelta = onDelta;
        flags.onThinking = onThinking;
        flags.onActivity = onActivity;
        result = await this.reply(flags, abort.signal);
      }

      cancelFiller();
      const streamSummary = vStream ? await vStream.finish() : { chunksCount: 0, preset: null, reaction: null, aborted: abort.signal.aborted };
      // the continuous stream ends with the turn: flush the encoder's last frames, then tell the phone
      if (opus) { await opus.end().catch(() => {}); if (!abort.signal.aborted) emit('opus-end', {}); }
      if (pcmSent && !abort.signal.aborted) emit('pcm-end', {});
      const interrupted = abort.signal.aborted || streamSummary.aborted;
      const cleanReply = voicePresets.stripVoiceTags(result?.reply || '');
      const recorded = this.callEngine.recordTurn(session.id, {
        userText: text,
        assistantText: cleanReply,
        model: result?.brain || activeModel,
        effort: activeEffort,
        preset: result?.voicePreset || streamSummary.preset,
        reaction: result?.voiceReaction || streamSummary.reaction,
        tools: toolsUsed,
        artifacts: result?.artifacts || [],
        image: result?.image || null,
        connectors: result?.connectors || [],
        links: result?.links || [],
        isAgent: isAgentTurn,
        interrupted,
        hadFrames: allImages.length,
      });

      let persistedInChat = false;
      const stepsList = [...activitySteps.values()];
      if (recorded?.showInChat && !session.isolated && !interrupted) {
        const savedId = this.d.log?.({
          said: text,
          answer: cleanReply,
          ...(result?.thinking && { thinking: result.thinking }),
          ...(stepsList.length && { toolSteps: stepsList }),
          model: result?.brain || activeModel,
          via: session.source === 'desktop' ? 'desktop' : 'phone',
          chatId: session.chatId || '',
        });
        if (savedId) {
          persistedInChat = true;
          if (!session.chatId) session.chatId = savedId;
        }
      }

      const payload = {
        ok: true,
        callId: session.id,
        reply: cleanReply,
        brain: result?.brain || activeModel,
        ...(result?.thinking && { thinking: result.thinking }),
        preset: recorded?.preset || null,
        reaction: recorded?.reaction || null,
        showInChat: Boolean(recorded?.showInChat),
        persisted: persistedInChat,
        tools: toolsUsed,
        steps: stepsList,
        ...(result?.artifacts?.length && { artifacts: result.artifacts }),
        ...(result?.image && { image: `/gallery/${result.image}` }),
        ...(result?.links?.length && { links: result.links }),
        ...(result?.connectors?.length && { connectors: result.connectors }),
        interrupted,
        audioChunks,
      };
      if (wantsStream) {
        emit('done', payload);
        if (!res.destroyed && !res.writableEnded) res.end();
      } else {
        this.send(res, 200, payload);
      }
    } catch (err) {
      cancelFiller();
      vStream?.abort();
      opus?.kill();
      const isAbort = abort.signal.aborted || err?.name === 'AbortError';
      if (isAbort) {
        this.callEngine.recordTurn(session.id, {
          userText: text,
          assistantText: '',
          model: activeModel,
          interrupted: true,
          hadFrames: allImages.length,
        });
      }
      const errPayload = { ok: false, interrupted: isAbort, error: isAbort ? 'Прервано пользователем.' : (err?.message || 'Ошибка звонка.') };
      if (wantsStream) {
        emit(isAbort ? 'done' : 'error', errPayload);
        if (!res.destroyed && !res.writableEnded) res.end();
      } else {
        this.send(res, isAbort ? 200 : 500, errPayload);
      }
    } finally {
      if (keepAlive) clearInterval(keepAlive);
      this.callEngine.clearActiveTurn(session.id, abort);
    }
  }

  async media(text, kind, opts = {}) {
    try {
      const said = await this.d.photo(text, kind, opts.ephemeral ? [] : (opts.history ?? this.turns).slice(-4));
      const m = /\[\[photo:([\w.-]+\.(?:png|webm))\]\]/.exec(said);
      const reply = said.replace(/\[\[photo:[^\]]*\]\]/g, '').trim() || 'Держи.';
      if (!opts.ephemeral && opts.history === undefined) this.turns.push({ role: 'user', content: text }, { role: 'assistant', content: reply });
      return { reply, brain: 'comfyui', image: m?.[1] || null };
    } catch (err) {
      return { reply: `Не вышло скинуть: ${err.message}`, brain: 'error' };
    }
  }

  async switchModel(text) {
    const wanted = parseModelCommand(text);
    if (!wanted || !this.d.switchModel) return null;
    const r = await this.d.switchModel(wanted).catch(() => null);
    return r?.ok ? { reply: `Переключилась на ${r.model}.`, brain: r.model } : null;
  }

  async reply(flags, signal) {
    const { text, ephemeral, privateMode, deepResearch, skills } = flags;
    const isolated = ephemeral || privateMode || flags.localOnly === true;
    if (/^новый разговор/i.test(text)) {
      if (!isolated && flags.history === undefined) this.turns = [];
      return { reply: 'Начинаем с чистого листа.', brain: 'altair' };
    }
    if (deepResearch) {
      try {
        const res = await this.runDeepResearch(text, { ...flags, signal });
        signal?.throwIfAborted();
        if (flags.history === undefined) this.turns.push({ role: 'user', content: text }, { role: 'assistant', content: res.reply });
        return { reply: res.reply, brain: res.brain };
      } catch (err) {
        return { reply: `Deep Research не прошёл: ${err.message}`, brain: 'error' };
      }
    }

    const skillMode = flags.localMode || (privateMode ? 'private' : 'chat');
    const needsHeavyTools = Boolean(
      flags.images?.length
      || skillMode === 'task'
      || /(?:penpot|пенпот|presenton|презентон|docker|докер|контейнер|комфи|comfy|lora|лора|нарисуй|сгенерируй|картинк|скрин|экран|вкладк|браузер|скачай|видео|файл|каталог|папк|kensaku|документ|docx|xlsx|pptx|pdf|powershell|терминал|скрипт|телефон|shizuku|буфер|почт|письм|календар|(?:fresh|фреш)[\s-]*(?:r[cs]{1,2}|р[ср]{1,2})?|рсс|ррс|rss|новост|лент|подписк|wger|тренировк|opennotebook|ноутбук|kiwix|кивикс|nomad|http:\/\/|https:\/\/|[a-z]:\\|\/[a-z])/i.test(text)
    );
    const compactChat = ['chat', 'nsfw', 'private'].includes(skillMode) && !needsHeavyTools;

    const baseSysParts = [this.d.persona({
      isolated,
      ephemeral,
      privateMode,
      localMode: flags.localMode,
      useVault: flags.useVault !== false,
      requestedModel: flags.requestedModel,
      compact: compactChat,
      voice: Boolean(flags.voice),
      liveCall: Boolean(flags.liveCall),
    }), PHONE_NOTE];
    baseSysParts.push('Поддерживай тему текущего диалога. Не упоминай личные факты, числа, расписание и технические детали из памяти без прямой связи с вопросом. Если данных не хватает, скажи об этом.');
    if (ephemeral) baseSysParts.push('Временный чат: не ссылайся на долговременную память и не сохраняй факты.');
    if (privateMode) baseSysParts.push('Режим Приват (Vault): строго локальная обработка, данные и контекст только из Vault, выход в облако запрещён.');
    // the mode's own rules (Obsidian GENESIS/Правила режимов): chat, task, 18+ (and 18+ RP), private
    const modeRulesBlock = typeof this.d.modeRules === 'function' ? this.d.modeRules(skillMode) : '';
    if (modeRulesBlock) baseSysParts.push(modeRulesBlock);
    const pluginCtx = this.pluginsEngine().buildPromptContext({
      mode: skillMode,
      ephemeral: Boolean(ephemeral),
      userText: text,
    });
    publishContextActivity(flags.onActivity, 'plugin', pluginCtx.activePluginIds);
    if (pluginCtx.blocked) {
      return {
        reply: pluginCtx.blockReason || 'Запрос заблокирован правилом безопасности.',
        brain: 'guard',
        ...(pluginCtx.warnings?.length && { warnings: pluginCtx.warnings }),
      };
    }
    const skillCtx = this.skillsEngine().buildPromptContext({
      mode: skillMode,
      ephemeral: Boolean(ephemeral),
      explicitSkills: flags.skills,
      userText: text,
      isCloud: false,
    });
    publishContextActivity(flags.onActivity, 'skill', skillCtx.activeSkillIds);
    const connCtx = await this.connectorsEngine().resolveTurnContext({
      text,
      mode: skillMode,
      ephemeral: Boolean(ephemeral),
      isCloud: false,
      onActivity: flags.onActivity,
    });
    // 2.7a: the phone chat runs on local models only, so local-only styles and voices are fine here
    const styleTurn = this.d.stylesEngine?.resolveTurn({ text: connCtx.cleanedText || text, isCloud: false }) || null;
    const act = flags.onActivity;
    if (styleTurn?.block) publishContextActivity(act, 'skill', [styleTurn.styleName || styleTurn.name || 'Writing Style']);
    const effectiveText = styleTurn?.cleanedText || connCtx.cleanedText || text;
    const missingFallback = (Array.isArray(flags.skills) ? flags.skills : [])
      .filter((sk) => !skillCtx.activeSkillIds.includes(sk) && !skillCtx.pausedSkillIds.includes(sk) && SKILL_NOTES[sk])
      .map((sk) => SKILL_NOTES[sk]);
    const baseSystemPrompt = baseSysParts.filter(Boolean).join('\n');
    const toolActionHint = flags.btw !== true
      ? (compactChat
        ? 'Если нужны внешние факты, заметки или память — сразу вызывай инструмент; на обычную реплику отвечай живо и по делу.'
        : 'Если просят сделать действие в инструменте (Penpot, Presenton, Docker, веб-поиск, Obsidian) — сразу вызови tool call. Не переспрашивай мелкие детали (подставь сам: русский, 5 слайдов) и не выводи код/JSON вместо вызова. '
          + 'Для браузера, открытых вкладок, сайтов и скачивания медиа ВСЕГДА используй web_tabs, web_read, web_act, web_download и web_search (никогда не лезь в agent-desktop, pc_tool_run или терминал ради вкладок браузера!). '
          + 'При обсуждении сайта, треда или ленты с фото и видео скачивание разрешено на автомате: сразу вызывай web_download (можно по коротким кодам mediaRefs: ["M1", "M2", ...] из web_read) для нужных картинок и видео и вставляй маркеры [[file:ID|имя]] прямо в нужные места ответа (пачкой подряд или рядом с каждой записью). Не выдумывай скачку словами и не вставляй ![...](http...).')
      : '';
    const skillsText = [
      styleTurn?.block,
      skillCtx.text,
      pluginCtx.text,
      connCtx.contextBlock,
      (!compactChat || connCtx.usedConnectorIds.length) ? connCtx.hintsBlock : '',
      toolActionHint,
      ...missingFallback,
      flags.slashSystemHint,
    ].filter(Boolean).join('\n\n');
    const sysContent = [baseSystemPrompt, skillsText].filter(Boolean).join('\n');

    const rawHistory = flags.history ?? (isolated ? [] : this.turns);
    const mappedHistory = rawHistory.map((row) => (row?.role === 'assistant' && typeof row.content === 'string' && row.content.includes('[[file:')
      ? { ...row, content: row.content.replace(/\[\[file:[A-Za-z0-9_-]{2,80}\|([^\]\n|]{1,180})\]\]/g, '[вложено: $1]') }
      : row));
    const scope = scopeOf({ localMode: flags.localMode, privateMode, ephemeral: ephemeral || flags.btw === true });
    const useTools = flags.btw !== true && typeof this.toolHarness === 'function';
    const harnessCtx = {
      origin: flags.origin || 'phone',
      mode: skillMode,
      scope,
      ephemeral: Boolean(ephemeral),
      // Private and 18+ get every tool (Danyal 2026-11-25); the model stays local (localOnly above).
      // The network: private and Tor mode only through the Tor isolator, 18+ the open web, a temporary
      // chat or a message with a secret / Tor context none.
      isolated: Boolean(ephemeral),
      webNode: ephemeral ? null
        : (privateMode || flags.localMode === 'tor') ? 'tor'
          : (this.d.externalBlocked?.(text) ? null : 'main'),
      // the general search log (Obsidian) only from ordinary chat
      journal: !(ephemeral || privateMode || flags.localMode === 'nsfw' || flags.localMode === 'tor'),
      compactTools: compactChat,
      // pictures attached to this message (base64): a pose / composition reference for ComfyUI
      attachedImages: Array.isArray(flags.images) ? flags.images : [],
      userText: text,
      initialConnectors: connCtx.usedConnectorIds,
      ...(flags.benchPolicy && { benchPolicy: flags.benchPolicy }),
      ...(typeof flags.askUser === 'function' && { askUser: flags.askUser }),
    };
    const estimateBpeTokens = (s) => {
      const str = String(s || '');
      if (!str) return 0;
      const base = estimateTokens(str);
      // Qwen4/Gemma4 BPE splits Cyrillic roughly 1.45x denser than the ASCII-weighted char heuristic.
      return /[а-яё]/i.test(str) ? Math.ceil(base * 1.45) : base;
    };
    let toolSchemaTokens = 0;
    if (useTools) {
      if (typeof this.toolHarness().getOllamaSchemas === 'function') {
        const schemas = this.toolHarness().getOllamaSchemas(harnessCtx);
        toolSchemaTokens = schemas.length ? estimateTokens(JSON.stringify(schemas)) : 0;
      } else {
        toolSchemaTokens = needsHeavyTools ? 6200 : 650;
      }
    }
    const toolWorkTokens = useTools ? (needsHeavyTools ? 3200 : 1200) : 250;
    const activeCtxLimit = resolveContextLimit(flags.requestedModel || 'auto', 'ollama');
    const fixedTokens = estimateBpeTokens(sysContent) + estimateBpeTokens(effectiveText) + toolSchemaTokens + toolWorkTokens;
    const reserveTokens = Math.max(1024, Math.floor(activeCtxLimit * 0.2));
    const historyBudget = Math.max(0, activeCtxLimit - fixedTokens - reserveTokens);
    let keptTokens = 0;
    let firstKeepIdx = mappedHistory.length;
    while (firstKeepIdx > 0) {
      const msgTok = estimateBpeTokens(mappedHistory[firstKeepIdx - 1]?.content || '') + 8;
      if (keptTokens + msgTok > historyBudget) break;
      keptTokens += msgTok;
      firstKeepIdx -= 1;
    }
    const historySlice = mappedHistory.slice(firstKeepIdx);
    const userMsg = { role: 'user', content: effectiveText, ...(flags.images?.length ? { images: flags.images } : {}) };
    const messages = [
      { role: 'system', content: sysContent },
      ...historySlice,
      userMsg,
    ];
    const abort = new AbortController();
    // one brain turn per message, however many tool rounds it takes (main.js opens it, this closes it)
    const brainTurn = flags.btw === true ? null : {};
    const endBrainTurn = (outcome) => { try { return this.d.brainTurnEnd?.(brainTurn, outcome) || null; } catch { return null; } };
    try {
      const opts = {
        ...(brainTurn && { brainTurn }),
        scope,
        ephemeral: ephemeral || flags.btw === true,
        localOnly: isolated,
        source: privateMode ? 'vault' : undefined,
        skills,
        requestedModel: flags.requestedModel,
        ...(flags.effort !== undefined && { effort: flags.effort }),
        useVault: flags.btw === true ? false : flags.useVault !== false,
        mobile: true,
        voice: Boolean(flags.voice || flags.liveCall),
        numPredict: (flags.benchPolicy?.maxPredict > 0) ? flags.benchPolicy.maxPredict : -1,
        contextParts: { systemPrompt: baseSystemPrompt, skillsText },
        ...(flags.requireVision && { requireVision: true }),
        ...(flags.localMode && { localMode: flags.localMode }),
      };
      opts.onActivity = flags.onActivity;
      const tagFilter = flags.voice && !flags._rawVoiceStream && typeof flags.onDelta === 'function'
        ? voicePresets.createStreamTagFilter(flags.onDelta)
        : null;
      const filteredOnDelta = tagFilter ? (delta) => tagFilter.push(delta) : flags.onDelta;
      if (typeof filteredOnDelta === 'function') opts.onDelta = filteredOnDelta;
      if (typeof flags.onThinking === 'function') opts.onThinking = flags.onThinking;
      const requestSignal = signal ? AbortSignal.any([signal, abort.signal]) : abort.signal;
      const eyesCache = {};
      let turnIndex = 0;
      const harnessRes = useTools
        ? await this.toolHarness().runLoop({
          messages,
          ctx: harnessCtx,
          runTurn: ({ messages: turnMsgs, tools, onDelta: turnDelta, signal: turnSignal }) => {
            const isContinuation = turnIndex > 0;
            turnIndex += 1;
            return this.d.chat(turnMsgs, turnSignal, {
              ...opts,
              _eyesCache: eyesCache,
              skipPrep: isContinuation,
              tools,
              onDelta: turnDelta,
            });
          },
          onActivity: flags.onActivity,
          onDelta: filteredOnDelta,
          onStreamReset: flags.onStreamReset,
          parseUseTag: parseModelUseTag,
          stripUseTags: stripModelUseTags,
          fallbackQuery: effectiveText,
          signal: requestSignal,
        })
        : await this.d.chat(messages, requestSignal, opts);
      tagFilter?.end();
      requestSignal.throwIfAborted();
      const brain = harnessRes?.brain;
      const context = harnessRes?.context;
      const thinking = typeof harnessRes?.thinking === 'string' ? harnessRes.thinking.trim() : '';
      const reply = stripModelUseTags(String(harnessRes?.text || '').trim());
      const usedConnectors = Array.isArray(harnessRes?.connectors) ? harnessRes.connectors : [...connCtx.usedConnectorIds];
      const toolImage = harnessRes?.image || null;
      const artifacts = Array.isArray(harnessRes?.artifacts) ? harnessRes.artifacts : [];
      const links = Array.isArray(harnessRes?.links) && harnessRes.links.length
        ? harnessRes.links
        : extractLinks(reply);

      if (!reply && !toolImage && !artifacts.length) {
        endBrainTurn({ ok: false });
        return { reply: 'Модель промолчала. Спроси ещё раз, покороче.', brain };
      }
      const verdictId = endBrainTurn({ ok: true });
      const vDir = voicePresets.extractVoiceDirectives(reply);
      const finalReplyText = vDir.text || (vDir.reaction ? '…' : (reply || 'Готово.'));
      if (!isolated && flags.btw !== true && flags.history === undefined) {
        this.turns.push({ role: 'user', content: text }, { role: 'assistant', content: finalReplyText });
      }
      const contextStats = context || buildContextStats({
        model: brain || flags.requestedModel || 'auto',
        provider: 'ollama',
        systemPrompt: baseSystemPrompt,
        skillsText,
        messages: [...historySlice, userMsg, { role: 'assistant', content: finalReplyText }],
      });
      return {
        reply: finalReplyText,
        brain,
        ...(vDir.preset && { voicePreset: vDir.preset }),
        ...(vDir.reaction && { voiceReaction: vDir.reaction }),
        ...(thinking && { thinking }),
        context: contextStats,
        ...(toolImage && { image: toolImage }),
        ...(artifacts.length && { artifacts }),
        ...(links.length && { links }),
        ...(usedConnectors.length && { connectors: usedConnectors }),
        ...(pluginCtx.warnings?.length && { warnings: pluginCtx.warnings }),
        ...(flags.btw === true && { btw: true }),
        ...(verdictId && { verdictId }),
        ...(process.env.CAPRI_BENCH_MODELS === '1' && harnessRes?.usage && { usage: harnessRes.usage }),
        ...(process.env.CAPRI_BENCH_MODELS === '1' && harnessRes?.benchTurns && { benchTurns: harnessRes.benchTurns }),
        ...(process.env.CAPRI_BENCH_MODELS === '1' && harnessRes?.benchTools && { benchTools: harnessRes.benchTools }),
        ...(process.env.CAPRI_BENCH_MODELS === '1' && harnessRes?.diagnostics && { diagnostics: harnessRes.diagnostics }),
      };
    } catch (err) {
      endBrainTurn({ ok: false, error: err, aborted: abort.signal.aborted || signal?.aborted === true });
      if (process.argv.includes('--dev')) console.error('[phone] chat failed:', err?.stack || err);
      return { reply: `Не вышло ответить: ${err.message}`, brain: 'error' };
    }
  }

  async turn(flags, voice, signal) {
    if (signal?.aborted) return CHAT_ABORTED;
    const text = flags.text;
    const isolated = flags.ephemeral || flags.privateMode || flags.localOnly === true;
    const isBtw = flags.btw === true;
    const search = /^найди в сети:\s*([\s\S]+)$/i.exec(text)?.[1].trim();
    if (search && !flags.deepResearch) {
      if (isolated || this.d.externalBlocked?.(search)) {
        return { reply: 'Обычный веб-поиск недоступен в этом режиме.', brain: 'error', pose: '' };
      }
      try {
        const found = await this.d.webSearch?.(search);
        if (!found) throw new Error('browser unavailable');
        const links = (found.results || []).slice(0, 3).map((item) => `${item.title || item.url} — ${item.url}`);
        return { reply: links.join('\n\n') || 'По этому запросу в браузере ничего не нашлось.', brain: 'web', pose: '' };
      } catch {
        return { reply: 'Браузерный поиск сейчас недоступен. Результатов нет.', brain: 'error', pose: '' };
      }
    }
    const skipMediaBypass = /(?:penpot|пенпот|presenton|презентон)/i.test(text);
    const media = !isolated && !isBtw && !flags.deepResearch && !flags.benchPolicy?.requireComfyTool
      && this.d.photo && (flags.forceDraw ? 'photo' : (skipMediaBypass ? null : this.d.mediaKind?.(text)));
    const { reply: rawReply, brain, thinking, image, artifacts, links, context, connectors, warnings, verdictId, usage, benchTurns, benchTools, diagnostics, voicePreset, voiceReaction } = media ? await this.media(text, media, flags)
      : (!isolated && !isBtw && !flags.deepResearch && (!flags.requestedModel || flags.requestedModel === 'auto') && await this.switchModel(text))
        || await this.reply({ ...flags, voice: Boolean(voice) }, signal);
    if (signal?.aborted) return CHAT_ABORTED;
    const turnVoiceDir = voicePresets.extractVoiceDirectives(rawReply);
    const chosenPreset = voicePreset || turnVoiceDir.preset || null;
    const chosenReaction = voiceReaction || turnVoiceDir.reaction || null;
    const reply = turnVoiceDir.text || (chosenReaction ? '…' : rawReply);

    // Временные чаты (ephemeral), приватный Vault (privateMode), 18+ (localOnly), btw и useVault: false не утекают в общий лог чатов
    if (brain !== 'error' && brain !== 'guard' && !isolated && !isBtw && flags.useVault !== false && !/^новый разговор/i.test(text)) {
      this.d.log?.({
        said: text,
        answer: image ? `${reply}\n[[photo:${image}]]` : reply,
        ...(thinking && { thinking }),
      });
      this.d.indexTurnMemory?.({ said: text, answer: reply });
    } else if (brain !== 'error' && brain !== 'guard' && isolated && !isBtw && flags.ephemeral !== true) {
      // useVault:false (the phone's 18+) is about the common notes; the branch keeps its own memory regardless
      // private and 18+ keep their own memory (decision 2026-11-30): facts go encrypted into that branch only
      const scope = scopeOf({ localMode: flags.localMode, privateMode: flags.privateMode === true });
      if (scope.branch !== 'general') this.d.indexBranchMemory?.({ branch: scope.branch, said: text, answer: reply });
    } else if (isolated && brain !== 'error' && process.argv.includes('--dev')) {
      console.log(`[memory] closed-branch turn not indexed (btw=${isBtw} ephemeral=${flags.ephemeral === true} useVault=${flags.useVault})`);
    }
    const finalLinks = Array.isArray(links) && links.length ? links : extractLinks(reply);
    const out = {
      reply,
      brain,
      pose: '',
      ...(thinking && { thinking }),
      ...(isBtw && { btw: true }),
      ...(image && { image: `/gallery/${image}` }),
      ...(artifacts?.length && { artifacts }),
      ...(finalLinks.length && { links: finalLinks }),
      ...(context && { context }),
      ...(connectors?.length && { connectors }),
      ...(warnings?.length && { warnings }),
      ...(verdictId && { verdictId }),
      ...(process.env.CAPRI_BENCH_MODELS === '1' && usage && { usage }),
      ...(process.env.CAPRI_BENCH_MODELS === '1' && benchTurns && { benchTurns }),
      ...(process.env.CAPRI_BENCH_MODELS === '1' && benchTools && { benchTools }),
      ...(process.env.CAPRI_BENCH_MODELS === '1' && diagnostics && { diagnostics }),
    };
    if (voice && brain !== 'error') {
      const speakText = chosenReaction && reply === '…' ? '' : reply;
      const speakOpts = {
        ...(chosenPreset && { preset: chosenPreset }),
        ...(chosenReaction && { reaction: chosenReaction }),
        branch: flags.localMode || (flags.privateMode ? 'private' : 'general'),
      };
      const data = await this.d.speak(speakText, speakOpts).catch(() => null);
      if (signal?.aborted) return CHAT_ABORTED;
      if (data) {
        const id = `${crypto.randomUUID().replace(/-/g, '')}.mp3`;
        this.audio.set(id, { data, at: Date.now() });
        this.pruneAudio();
        out.audio = `/audio/${id}`;
      }
    }
    if (flags.privateChatId && !isBtw && brain !== 'error' && !signal?.aborted) {
      try {
        await this.d.savePrivateChat(flags.privateChatId, [
          { role: 'user', content: flags.privateUserText ?? text },
          { role: 'assistant', content: reply },
        ], { append: true });
        out.vaultSaved = true;
      } catch (err) {
        out.vaultSaved = false;
        out.vaultError = [403, 409, 413].includes(err?.status) ? err.message : 'Приватный Vault недоступен.';
      }
    } else if (flags.privateSaveError && brain !== 'error') {
      out.vaultSaved = false;
      out.vaultError = flags.privateSaveError;
    }
    return out;
  }
}

module.exports = {
  PhoneBridge,
  newToken,
  tokenMatches,
  addresses,
  controlPatch,
  parseModelCommand,
  parsePromptFlags,
  DEFAULT_SUGGESTIONS,
};
