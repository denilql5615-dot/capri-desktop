'use strict';

// Altair's Samantha (Татьяна Шитова) voice map: 30 emotional presets (25 families + 5 gradations)
// and 189 instant vocal reactions (52 live nonverbal + 137 verbal across 39 slots).
// Three-layer routing:
//   1) Explicit tags in Altair's reply: [voice:smirk], [react:sigh_breath] (parsed & stripped before UI/TTS)
//   2) Explicit code / brain / mode override: { preset, emotion, reaction, branch }
//   3) Fast (<0.2 ms) Russian lexical/prosodic fallback: inferPreset(text, opts) -> 'neutral'

const fs = require('node:fs');
const path = require('node:path');

const DEFAULTS = {
  presetsDir: 'D:\\Capri\\models\\voice\\presets',
  reactionsDir: 'D:\\Capri\\models\\voice\\reactions',
};

const GROUPS = [
  { id: 'base', ru: 'База и тепло', presets: ['neutral', 'warm', 'empathy', 'hope'] },
  { id: 'playful', ru: 'Радость, ирония, драйв', presets: ['joy', 'smirk', 'excitement', 'pride', 'admiration'] },
  { id: 'mind', ru: 'Ум, интерес, трепет', presets: ['interest', 'surprise', 'awe'] },
  { id: 'sad', ru: 'Грусть, тоска, усталость', presets: ['sad', 'longing', 'disappointment', 'tears_overwhelmed', 'boredom'] },
  { id: 'edge', ru: 'Раздражение, злость, защита', presets: ['annoyed_sam', 'annoyed_yenn', 'angry', 'disgust', 'jealousy'] },
  { id: 'vulnerable', ru: 'Тревога, страх, вина, смущение', presets: ['anxiety', 'fear', 'guilt', 'guilt_intense', 'embarrassment_light', 'embarrassment_shy', 'embarrassment_flustered'] },
  { id: 'intimate', ru: 'Близость, флирт, 18+', presets: ['desire'] },
];

const PRESETS = {
  neutral: { family: 0, group: 'base', ru: 'Спокойно / ровно', aliases: ['обычный', 'спокойно', 'ровно', 'база', 'нейтрально', 'calm', 'default', 'base'] },
  warm: { family: 1, group: 'base', ru: 'Тепло / нежность', aliases: ['тепло', 'нежно', 'ласка', 'любовь', 'уют', 'забота', 'love', 'tender', 'affection'] },
  empathy: { family: 11, group: 'base', ru: 'Сочувствие / поддержка', aliases: ['сочувствие', 'поддержка', 'утешение', 'понимание', 'жалость', 'compassion', 'support', 'comfort'] },
  hope: { family: 10, group: 'base', ru: 'Надежда', aliases: ['надежда', 'оптимизм', 'вера', 'светло', 'hopeful', 'optimism'] },
  joy: { family: 2, group: 'playful', ru: 'Радость', aliases: ['радость', 'весело', 'счастье', 'улыбка', 'happy', 'happiness', 'cheerful'] },
  smirk: { family: 3, group: 'playful', ru: 'Ухмылка / ирония', aliases: ['ухмылка', 'ирония', 'сарказм', 'подкол', 'ехидно', 'хитро', 'irony', 'sarcasm', 'tease', 'playful'] },
  excitement: { family: 5, group: 'playful', ru: 'Азарт / восторг', aliases: ['азарт', 'восторг', 'драйв', 'ура', 'огонь', 'энергия', 'excited', 'hype', 'thrill'] },
  pride: { family: 8, group: 'playful', ru: 'Гордость / уверенность', aliases: ['гордость', 'уверенность', 'триумф', 'победа', 'proud', 'confident'] },
  admiration: { family: 7, group: 'playful', ru: 'Восхищение', aliases: ['восхищение', 'уважение', 'комплимент', 'браво', 'admire', 'impressed'] },
  interest: { family: 4, group: 'mind', ru: 'Интерес / любопытство', aliases: ['интерес', 'любопытство', 'внимание', 'заинтересованно', 'curious', 'curiosity', 'engaged'] },
  surprise: { family: 12, group: 'mind', ru: 'Удивление', aliases: ['удивление', 'шок', 'неожиданно', 'ого', 'surprised', 'shock', 'astonishment'] },
  awe: { family: 9, group: 'mind', ru: 'Благоговение / трепет', aliases: ['благоговение', 'трепет', 'величие', 'масштаб', 'wonder', 'reverence'] },
  sad: { family: 13, group: 'sad', ru: 'Грусть', aliases: ['грусть', 'печаль', 'жаль', 'грустно', 'sadness', 'sorrow'] },
  longing: { family: 14, group: 'sad', ru: 'Тоска / ностальгия', aliases: ['тоска', 'ностальгия', 'скучаю', 'меланхолия', 'nostalgia', 'melancholy', 'yearning'] },
  disappointment: { family: 15, group: 'sad', ru: 'Разочарование', aliases: ['разочарование', 'досада', 'обидно', 'disappointed', 'letdown'] },
  tears_overwhelmed: { family: 16, group: 'sad', ru: 'Слёзы / накрыло', aliases: ['слёзы', 'слезы', 'плач', 'рыдание', 'накрыло', 'больно', 'tears', 'crying', 'overwhelmed'] },
  boredom: { family: 25, group: 'sad', ru: 'Скука / усталость', aliases: ['скука', 'усталость', 'лениво', 'тоскливо', 'зевота', 'bored', 'tired', 'weary'] },
  annoyed_sam: { family: 17, group: 'edge', ru: 'Раздражение (мягкое)', aliases: ['раздражение', 'недовольство', 'упрёк', 'ворчливо', 'annoyed', 'irritated'] },
  annoyed_yenn: { family: 17, group: 'edge', ru: 'Раздражение (колкое)', aliases: ['колкое', 'резко', 'холодно', 'йеннифэр', 'осадить', 'строго', 'sharp', 'stern', 'snarky'] },
  angry: { family: 18, group: 'edge', ru: 'Злость / гнев', aliases: ['злость', 'гнев', 'бешенство', 'ярость', 'злюсь', 'anger', 'rage', 'furious', 'mad'] },
  disgust: { family: 19, group: 'edge', ru: 'Отвращение', aliases: ['отвращение', 'брезгливость', 'фу', 'гадость', 'мерзость', 'ew', 'gross', 'revulsion'] },
  jealousy: { family: 20, group: 'edge', ru: 'Ревность', aliases: ['ревность', 'ревную', 'собственничество', 'обида', 'jealous', 'possessive'] },
  anxiety: { family: 22, group: 'vulnerable', ru: 'Тревога / волнение', aliases: ['тревога', 'волнение', 'нервы', 'беспокойство', 'напряжение', 'anxious', 'worried', 'nervous'] },
  fear: { family: 21, group: 'vulnerable', ru: 'Страх / испуг', aliases: ['страх', 'испуг', 'боюсь', 'ужас', 'паника', 'scared', 'afraid', 'panic'] },
  guilt: { family: 23, group: 'vulnerable', ru: 'Вина / извинение', aliases: ['вина', 'виновата', 'извинение', 'прости', 'стыд', 'guilty', 'apology', 'sorry'] },
  guilt_intense: { family: 23, group: 'vulnerable', ru: 'Вина (глубокая)', aliases: ['раскаяние', 'глубокая_вина', 'сильно_виновата', 'remorse', 'deep_guilt'] },
  embarrassment_light: { family: 24, group: 'vulnerable', ru: 'Смущение (лёгкое)', aliases: ['смущение_лёгкое', 'смущение', 'неловко', 'засмущалась', 'shy_smile', 'embarrassed'] },
  embarrassment_shy: { family: 24, group: 'vulnerable', ru: 'Смущение (робкое)', aliases: ['смущение_робкое', 'робко', 'застенчивость', 'стесняюсь', 'shy', 'bashful'] },
  embarrassment_flustered: { family: 24, group: 'vulnerable', ru: 'Смущение (сбивчивое)', aliases: ['смущение_сильное', 'растерялась', 'покраснела', 'сбилась', 'flustered', 'blushing'] },
  desire: { family: 6, group: 'intimate', ru: 'Желание / флирт / 18+', aliases: ['желание', 'флирт', 'близость', 'интим', 'страсть', 'томно', '18+', 'nsfw', 'flirt', 'intimate', 'seductive', 'sensual'] },
};

// Primary preset per family number (0..25) so [voice:03] or [voice:18] works too.
const FAMILY_PRIMARY = {
  0: 'neutral', 1: 'warm', 2: 'joy', 3: 'smirk', 4: 'interest', 5: 'excitement',
  6: 'desire', 7: 'admiration', 8: 'pride', 9: 'awe', 10: 'hope', 11: 'empathy',
  12: 'surprise', 13: 'sad', 14: 'longing', 15: 'disappointment', 16: 'tears_overwhelmed',
  17: 'annoyed_sam', 18: 'angry', 19: 'disgust', 20: 'jealousy', 21: 'fear',
  22: 'anxiety', 23: 'guilt', 24: 'embarrassment_light', 25: 'boredom',
};

const ALIAS_INDEX = new Map();
for (const [id, meta] of Object.entries(PRESETS)) {
  ALIAS_INDEX.set(id, id);
  ALIAS_INDEX.set(id.replace(/_/g, '-'), id);
  ALIAS_INDEX.set(id.replace(/_/g, ' '), id);
  for (const a of meta.aliases) {
    const norm = normalizeKey(a);
    if (norm && !ALIAS_INDEX.has(norm)) ALIAS_INDEX.set(norm, id);
  }
}

const REACTION_ALIASES = {
  // Nonverbal (live recordings)
  laugh: 'laugh_full', смех: 'laugh_full', смеюсь: 'laugh_full', хохот: 'laugh_full', хаха: 'laugh_full',
  chuckle: 'laugh_chuckle', смешок: 'laugh_chuckle', хихи: 'laugh_chuckle', усмешка: 'laugh_chuckle',
  sigh: 'sigh_breath', вздох: 'sigh_breath', выдох: 'sigh_breath', эх: 'sigh_breath',
  gasp: 'gasp_startle', вздрог: 'gasp_startle', ах: 'gasp_startle', ой_испуг: 'gasp_startle',
  sob: 'cry_sob', cry: 'cry_sob', всхлип: 'cry_sob', плач: 'cry_sob',
  groan: 'groan_pain_sigh', moan: 'groan_pain_sigh', стон: 'groan_pain_sigh', уф: 'groan_pain_sigh',
  whisper: 'whisper', шёпот: 'whisper', шепот: 'whisper', тихо: 'whisper',
  yawn: 'yawn_cough', зевок: 'yawn_cough', кашель: 'yawn_cough',
  // Common verbal aliases
  ага: 'uh_huh', ясно: 'got_it', слушаю: 'listening', любопытно: 'interesting',
  хм: 'hmm', секунду: 'wait_sec', точно: 'eureka', сомнение: 'doubt',
  вау: 'wow', ура: 'yay', победа: 'slang_win', подкол: 'tease',
  спасибо: 'thanks', блин: 'damn', скучно: 'bored', фух: 'relief',
  фу: 'ew', нет: 'nope', прости: 'sorry', держись: 'sympathy',
  тише: 'comfort', смущаюсь: 'blush', флирт: 'flirt_tease', ревность: 'jealous_poke',
  ой: 'startle', стоп: 'stop', эй: 'hey', а: 'what',
};

const TAG_RE = /\[(voice|preset|emotion|react|reaction)\s*:\s*([^\]]+)\]/gi;

let reactionsMapCache = null;
const lastPickedBySlot = new Map();

function normalizeKey(raw) {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[\s-]+/g, '_');
}

function resolvePresetId(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const s = String(raw).trim();
  if (!s) return null;
  // Numeric family shortcut: "3", "03", "18"
  if (/^\d{1,2}$/.test(s)) {
    const n = Number(s);
    if (FAMILY_PRIMARY[n]) return FAMILY_PRIMARY[n];
  }
  const key = normalizeKey(s);
  if (PRESETS[key]) return key;
  if (ALIAS_INDEX.has(key)) return ALIAS_INDEX.get(key);
  // Try with original ё preserved (for keys containing ё)
  const rawLower = s.toLowerCase().replace(/[\s-]+/g, '_');
  if (ALIAS_INDEX.has(rawLower)) return ALIAS_INDEX.get(rawLower);
  return null;
}

function resolvePreset(keyOrAlias, { presetsDir = DEFAULTS.presetsDir, requireFile = false } = {}) {
  const id = resolvePresetId(keyOrAlias);
  if (!id) return null;
  const file = path.join(presetsDir, `${id}.wav`);
  const txt = path.join(presetsDir, `${id}.txt`);
  const exists = fs.existsSync(file);
  if (requireFile && !exists) return null;
  return { id, file, txt, exists, meta: PRESETS[id] };
}

function resolveReactionSlot(raw, map = null) {
  if (!raw) return null;
  const key = normalizeKey(raw);
  const direct = REACTION_ALIASES[key] || REACTION_ALIASES[String(raw).trim().toLowerCase()] || key;
  if (!map) return direct;
  if (map.nonverbal?.[direct]?.length) return direct;
  if (map.verbal?.[direct]?.length) return direct;
  if (map.nonverbal?.[key]?.length) return key;
  if (map.verbal?.[key]?.length) return key;
  return null;
}

/** Parse and strip [voice:...] / [react:...] tags from Altair's reply. */
function extractVoiceDirectives(text) {
  const src = String(text || '');
  let preset = null;
  let reaction = null;
  let rawPreset = null;
  let rawReaction = null;
  const cleaned = src.replace(TAG_RE, (_match, kind, value) => {
    const k = kind.toLowerCase();
    const v = String(value || '').trim();
    if (k === 'react' || k === 'reaction') {
      if (!rawReaction) rawReaction = v;
      if (!reaction) reaction = resolveReactionSlot(v);
    } else {
      if (!rawPreset) rawPreset = v;
      if (!preset) preset = resolvePresetId(v);
    }
    return '';
  }).replace(/^[ \t]+/, '').replace(/[ \t]{2,}/g, ' ').trim();
  return { text: cleaned, preset, reaction, rawPreset, rawReaction };
}

function stripVoiceTags(text) {
  return extractVoiceDirectives(text).text;
}

/**
 * Wrap a streaming delta callback so leading [voice:...] / [react:...] tags never flash in chat UI.
 * Buffers at most 96 chars only when output begins with '[', then streams every subsequent chunk live.
 */
function createStreamTagFilter(onDelta) {
  if (typeof onDelta !== 'function') return null;
  let settled = false;
  let buf = '';
  const flush = (chunk) => {
    const out = stripVoiceTags(chunk);
    if (out) onDelta(out);
  };
  return {
    push(delta) {
      const piece = String(delta || '');
      if (!piece) return;
      if (settled) return onDelta(piece);
      buf += piece;
      const trimmedStart = buf.replace(/^\s+/, '');
      if (!trimmedStart) return;
      if (!trimmedStart.startsWith('[')) {
        settled = true;
        const out = buf;
        buf = '';
        return onDelta(out);
      }
      // Wait while we're still inside leading [voice:...] / [react:...] tags (max 96 chars)
      const afterTags = trimmedStart.replace(/^(?:\[(?:voice|preset|emotion|react|reaction)\s*:[^\]]+\]\s*)+/i, '');
      const startsAnotherPartialTag = afterTags.startsWith('[') && !afterTags.includes(']');
      if (!startsAnotherPartialTag && afterTags.length > 0 && afterTags !== trimmedStart) {
        settled = true;
        buf = '';
        return onDelta(afterTags);
      }
      if (buf.length >= 96 || (trimmedStart.includes(']') && afterTags === trimmedStart)) {
        settled = true;
        const out = buf;
        buf = '';
        return flush(out);
      }
    },
    end() {
      if (!settled && buf) {
        settled = true;
        const out = buf;
        buf = '';
        flush(out);
      }
    },
  };
}

// Fast (<0.2 ms) zero-LLM fallback when no explicit tag or brain emotion is supplied.
const HEURISTIC_RULES = [
  ['tears_overwhelmed', /(?:слез[ыа]|слёз[ыа]|рыда[юе]|не\s+могу\s+больше|сердце\s+разрывается|так\s+больно)/i],
  ['angry', /(?:бесит|хватит\s+уже|ненавижу|чёрт\s+возьми|черт\s+возьми|отвали|не\s+смей|достал[оаи]|прекрати\s+сейчас)/i],
  ['disgust', /(?:фу[,\s!]|мерзость|гадость|тошнит|отвратительно|брезг)/i],
  ['fear', /(?:берегись|осторожно|страшно|боюсь|ужас|паника|кошмар|замри)/i],
  ['jealousy', /(?:кто\s+это\s+там|ревну|к\s+кому\s+ты|конечно,\s+иди\s+к)/i],
  ['guilt_intense', /(?:мне\s+безумно\s+стыдно|я\s+сильно\s+подвела|не\s+прощу\s+себе|прости\s+меня,\s+пожалуйста)/i],
  ['guilt', /(?:прости|извини|виновата|моя\s+ошибка|мой\s+косяк|не\s+хотела\s+обидеть)/i],
  ['embarrassment_flustered', /(?:вся\s+покраснела|я\s+растерялась|засмущал\s+меня|ну\s+перестань\s+же)/i],
  ['embarrassment_shy', /(?:не\s+смотри\s+так|мне\s+неловко|я\s+смущаюсь|забудь,\s+пожалуйста)/i],
  ['desire', /(?:иди\s+ко\s+мне|поближе|мурашки|поцелу|прикосн|ласкай|хочу\s+тебя|не\s+отпускай|только\s+ты\s+и\s+я|томно)/i],
  ['annoyed_yenn', /(?:ты\s+издеваешься|даже\s+не\s+думай|серьёзно\s+сейчас|серьезно\s+сейчас|ну\s+и\s+зачем\s+ты)/i],
  ['annoyed_sam', /(?:отстань|ну\s+сколько\s+можно|опять\s+ты|не\s+начинай|раздража)/i],
  ['anxiety', /(?:волнуюсь|тревож|неспокойно|переживаю|боюсь,\s+что|что-то\s+не\s+так)/i],
  ['empathy', /(?:тише,\s*тише|держись|я\s+рядом|я\s+тебя\s+понимаю|не\s+переживай|всё\s+наладится|все\s+наладится|сочувствую)/i],
  ['longing', /(?:скучала|скучаю|ностальг|тоскливо|вспоминаю\s+те\s+дни)/i],
  ['disappointment', /(?:ну\s+блин|жаль,\s+не\s+вышло|разочаров|ожидала\s+большего|опять\s+сорвалось)/i],
  ['sad', /(?:грустно|печально|жаль|тяжело\s+на\s+душе|плохо\s+сегодня)/i],
  ['boredom', /(?:скучно|тоска|спать\s+хочется|зеваю|устала\s+от\s+рутины|ой,\s*всё|ой,\s*все)/i],
  ['awe', /(?:невероятно\s+красиво|дух\s+захватывает|обалдеть,\s+как|космос|величественно)/i],
  ['admiration', /(?:восхищаюсь|вот\s+это\s+уровень|гениально|ты\s+лучший|браво|впечатляет)/i],
  ['excitement', /(?:сработало!|огонь!|ура!|погнали!|офигенно|круто!|восторг|азарт)/i],
  ['pride', /(?:что\s+и\s+требовалось\s+доказать|я\s+же\s+говорила|мы\s+сделали\s+это|горжусь)/i],
  ['surprise', /(?:серьёзно\?!|серьезно\?!|да\s+ладно!|ничего\s+себе|ого!|чего\?!|не\s+может\s+быть)/i],
  ['smirk', /(?:хах|хех|ага,\s+конечно|ну\s+ты\s+даёшь|ну\s+ты\s+даешь|как\s+скажешь|не\s+осуждаю|почти\.|сарказм|подловил)/i],
  ['joy', /(?:ха-ха|ахах|рада\s+за|отлично!|супер!|класс!|весело|улыбнул)/i],
  ['hope', /(?:верю,\s+что|обязательно\s+получится|всё\s+получится|все\s+получится|надеюсь|скоро\s+будет\s+лучше)/i],
  ['interest', /(?:любопытно|интересно|расскажи\s+подробнее|а\s+что\s+дальше|давай\s+разберёмся|давай\s+разберемся|интригу)/i],
  ['warm', /(?:спасибо|милый|родной|обнимаю|тепло|приятно|доброе\s+утро|спокойной\s+ночи|сладких\s+снов|люблю)/i],
];

function inferPreset(text, { preset, emotion, branch, mode } = {}) {
  const explicit = resolvePresetId(preset) || resolvePresetId(emotion);
  if (explicit) return explicit;
  const src = stripVoiceTags(text);
  for (const [id, re] of HEURISTIC_RULES) {
    if (re.test(src)) return id;
  }
  const b = String(branch || mode || '').toLowerCase();
  if (b === 'nsfw' || b === '18+' || b === '18+ rp') return 'desire';
  return 'neutral';
}

function loadReactionsMap(reactionsDir = DEFAULTS.reactionsDir) {
  const mapPath = path.join(reactionsDir, 'reactions-map.json');
  try {
    const stat = fs.statSync(mapPath);
    if (!reactionsMapCache || reactionsMapCache.path !== mapPath || reactionsMapCache.mtime !== stat.mtimeMs) {
      reactionsMapCache = {
        path: mapPath,
        mtime: stat.mtimeMs,
        data: JSON.parse(fs.readFileSync(mapPath, 'utf8')),
      };
    }
    return reactionsMapCache.data;
  } catch {
    return null;
  }
}

const REACTION_COMPATIBLE_PRESETS = Object.freeze({
  laugh_full: new Set(['joy', 'excitement']),
  laugh_chuckle: new Set(['joy', 'excitement', 'smirk', 'warm', 'pride', 'admiration', 'interest', 'desire']),
  sigh_breath: new Set(['sad', 'longing', 'disappointment', 'boredom', 'annoyed_sam', 'annoyed_yenn', 'guilt', 'guilt_intense', 'empathy', 'warm', 'neutral']),
  gasp_startle: new Set(['surprise', 'fear', 'awe', 'excitement', 'anxiety']),
  cry_sob: new Set(['tears_overwhelmed', 'sad', 'guilt_intense']),
  groan_pain_sigh: new Set(['annoyed_sam', 'annoyed_yenn', 'angry', 'disgust', 'desire', 'disappointment']),
  whisper: new Set(['desire', 'fear', 'anxiety', 'embarrassment_shy', 'embarrassment_flustered', 'warm']),
});

/**
 * Guard against jarring acoustic/emotional mismatches (e.g. loud laugh_full right before a calm neutral reply).
 * Downgrades laugh_full -> laugh_chuckle when preset is warm/smirk, or suppresses incompatible nonverbal clips.
 */
function matchReactionToPreset(slotOrAlias, presetId, { reactionsDir = DEFAULTS.reactionsDir } = {}) {
  const map = loadReactionsMap(reactionsDir);
  const slot = resolveReactionSlot(slotOrAlias, map);
  if (!slot) return null;
  const allowed = REACTION_COMPATIBLE_PRESETS[slot];
  if (!allowed || !presetId) return slot;
  const normPreset = String(presetId).trim().toLowerCase();
  if (allowed.has(normPreset)) return slot;
  if (slot === 'laugh_full' && REACTION_COMPATIBLE_PRESETS.laugh_chuckle.has(normPreset)) {
    return 'laugh_chuckle';
  }
  return null;
}

/** Pick a non-repeating WAV from D:\Capri\models\voice\reactions for a nonverbal or verbal slot. */
function pickReaction(slotOrAlias, { reactionsDir = DEFAULTS.reactionsDir, avoidLast = true } = {}) {
  const map = loadReactionsMap(reactionsDir);
  if (!map) return null;
  const slot = resolveReactionSlot(slotOrAlias, map);
  if (!slot) return null;
  const isNonverbal = Boolean(map.nonverbal?.[slot]?.length);
  const kind = isNonverbal ? 'nonverbal' : 'verbal';
  const rawList = isNonverbal ? map.nonverbal[slot] : map.verbal?.[slot];
  if (!Array.isArray(rawList) || !rawList.length) return null;

  const items = rawList
    .map((entry) => {
      const name = typeof entry === 'string' ? entry : entry.file;
      return {
        slot,
        kind,
        file: path.join(reactionsDir, kind, name),
        name,
        text: typeof entry === 'string' ? '' : (entry.text || ''),
        dur_s: typeof entry === 'string' ? null : (entry.dur_s ?? null),
      };
    })
    .filter((it) => fs.existsSync(it.file));
  if (!items.length) return null;

  const prev = avoidLast ? lastPickedBySlot.get(slot) : null;
  const pool = items.length > 1 && prev ? items.filter((it) => it.name !== prev) : items;
  const chosen = pool[Math.floor(Math.random() * pool.length)];
  lastPickedBySlot.set(slot, chosen.name);
  return chosen;
}

/** Compact Russian voice cheat-sheet injected into Altair's system prompt only when voice is active. */
function promptHint({ includeIntimate = false } = {}) {
  const lines = [
    'Голосовая карта (озвучка включена): в самом начале ответа можешь поставить один тег интонации [voice:ID] и, если к месту, короткую реакцию [react:SLOT] — их не видно в чате, они сразу задают твой живой голос.',
    '• База и тепло: neutral (ровно), warm (нежно), empathy (поддержка), hope (надежда)',
    '• Радость и ирония: joy (радость), smirk (ухмылка/ирония), excitement (азарт), pride (гордость), admiration (восхищение)',
    '• Ум и реакция: interest (любопытство), surprise (удивление), awe (трепет)',
    '• Минор и усталость: sad (грусть), longing (тоска), disappointment (досада), tears_overwhelmed (слёзы), boredom (скука)',
    '• Напор и защита: annoyed_sam (мягкий упрёк), annoyed_yenn (колко/строго), angry (злость), disgust (фу), jealousy (ревность)',
    '• Уязвимость: anxiety (тревога), fear (страх), guilt / guilt_intense (вина), embarrassment_light / embarrassment_shy / embarrassment_flustered (смущение)',
    includeIntimate
      ? '• Близость / 18+: desire (томно/флирт); реакции: whisper, groan_pain_sigh, sensual_mmm, flirt_tease, rom_whisper_call, rom_breath_react, rom_playful_dare, rom_shy_yes'
      : '• Близость: desire (флирт/нежность)',
    '• Живые звуки [react:...]: laugh_full, laugh_chuckle, sigh_breath, gasp_startle, whisper, groan_pain_sigh, cry_sob, yawn_cough (ставится редко, только где естественно).',
  ];
  return lines.join('\n');
}

function listPresets({ presetsDir = DEFAULTS.presetsDir } = {}) {
  return Object.entries(PRESETS).map(([id, meta]) => ({
    id,
    family: meta.family,
    group: meta.group,
    ru: meta.ru,
    available: fs.existsSync(path.join(presetsDir, `${id}.wav`)),
  }));
}

function listReactions({ reactionsDir = DEFAULTS.reactionsDir } = {}) {
  const map = loadReactionsMap(reactionsDir);
  if (!map) return { nonverbal: {}, verbal: {}, total: 0 };
  const nv = Object.fromEntries(Object.entries(map.nonverbal || {}).map(([k, v]) => [k, v.length]));
  const vb = Object.fromEntries(Object.entries(map.verbal || {}).map(([k, v]) => [k, v.length]));
  const total = Object.values(nv).reduce((a, b) => a + b, 0) + Object.values(vb).reduce((a, b) => a + b, 0);
  return { nonverbal: nv, verbal: vb, total };
}

module.exports = {
  DEFAULTS,
  GROUPS,
  PRESETS,
  FAMILY_PRIMARY,
  REACTION_ALIASES,
  resolvePresetId,
  resolvePreset,
  resolveReactionSlot,
  matchReactionToPreset,
  extractVoiceDirectives,
  stripVoiceTags,
  createStreamTagFilter,
  inferPreset,
  pickReaction,
  promptHint,
  listPresets,
  listReactions,
};
