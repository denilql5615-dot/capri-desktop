'use strict';

// Text as she should SAY it (2026-12-02): the voice model reads «12,4 ГБ», «llama.cpp», «fix/yt-cookies» and
// code in backticks badly (her own check: «ляма дудспи», «сервер CEST7», «ConfigJs там TTS engine alter»).
// Numbers become Russian words (with the noun's form after them), dates and times are read as people say
// them, code and links are left out, a few common names get a spoken form. What she writes is untouched.

const ONES_M = ['', 'один', 'два', 'три', 'четыре', 'пять', 'шесть', 'семь', 'восемь', 'девять'];
const ONES_F = ['', 'одна', 'две', 'три', 'четыре', 'пять', 'шесть', 'семь', 'восемь', 'девять'];
const TEENS = ['десять', 'одиннадцать', 'двенадцать', 'тринадцать', 'четырнадцать', 'пятнадцать', 'шестнадцать', 'семнадцать', 'восемнадцать', 'девятнадцать'];
const TENS = ['', '', 'двадцать', 'тридцать', 'сорок', 'пятьдесят', 'шестьдесят', 'семьдесят', 'восемьдесят', 'девяносто'];
const HUNDREDS = ['', 'сто', 'двести', 'триста', 'четыреста', 'пятьсот', 'шестьсот', 'семьсот', 'восемьсот', 'девятьсот'];

/** 1 файл, 2 файла, 5 файлов: which of the three forms goes with n. */
function plural(n, [one, few, many]) {
  const a = Math.abs(n) % 100; const b = a % 10;
  if (a > 10 && a < 20) return many;
  if (b === 1) return one;
  if (b >= 2 && b <= 4) return few;
  return many;
}

function triple(n, fem) {
  const out = [];
  out.push(HUNDREDS[Math.floor(n / 100)]);
  const t = n % 100;
  if (t >= 10 && t < 20) out.push(TEENS[t - 10]);
  else { out.push(TENS[Math.floor(t / 10)]); out.push((fem ? ONES_F : ONES_M)[t % 10]); }
  return out.filter(Boolean).join(' ');
}

/** A whole number in words (nominative); fem: «одна/две» for feminine nouns. Up to billions. */
function cardinal(n, { fem = false } = {}) {
  n = Math.trunc(Number(n));
  if (!Number.isFinite(n)) return '';
  if (n === 0) return 'ноль';
  if (n < 0) return `минус ${cardinal(-n, { fem })}`;
  const parts = [];
  const scales = [[1e9, ['миллиард', 'миллиарда', 'миллиардов'], false], [1e6, ['миллион', 'миллиона', 'миллионов'], false], [1e3, ['тысяча', 'тысячи', 'тысяч'], true]];
  for (const [size, forms, f] of scales) {
    const k = Math.floor(n / size);
    if (k) { parts.push(k === 1 && size === 1e3 ? 'тысяча' : `${triple(k, f)} ${plural(k, forms)}`); n %= size; }
  }
  if (n) parts.push(triple(n, fem));
  return parts.join(' ');
}

const ORD_UNITS = { 1: 'перв', 2: 'втор', 3: 'трет', 4: 'четвёрт', 5: 'пят', 6: 'шест', 7: 'седьм', 8: 'восьм', 9: 'девят' };
const ORD_TEENS = ['десят', 'одиннадцат', 'двенадцат', 'тринадцат', 'четырнадцат', 'пятнадцат', 'шестнадцат', 'семнадцат', 'восемнадцат', 'девятнадцат'];
const ORD_TENS = { 2: 'двадцат', 3: 'тридцат', 4: 'сороков', 5: 'пятидесят', 6: 'шестидесят', 7: 'семидесят', 8: 'восьмидесят', 9: 'девяност' };
const ORD_HUNDREDS = { 1: 'сот', 2: 'двухсот', 3: 'трёхсот', 4: 'четырёхсот', 5: 'пятисот', 6: 'шестисот', 7: 'семисот', 8: 'восьмисот', 9: 'девятисот' };

/** An ordinal in the genitive masculine/neuter («второго», «две тысячи двадцать шестого»): dates and years. */
// endings by case: gen «второго / третьего», prep «втором / третьем», nom (neuter) «второе / третье»
const ORD_END = { gen: ['ого', 'ьего'], prep: ['ом', 'ьем'], nom: ['ое', 'ье'] };

/** An ordinal number in words, in a case: 'gen' (default), 'prep' or 'nom' (neuter) — dates and years. */
function ordinal(n, kase = 'gen') {
  n = Math.trunc(n);
  const [e, eThird] = ORD_END[kase] || ORD_END.gen;
  const end = (stem) => (stem === 'трет' ? `трет${eThird}` : `${stem}${stem === 'втор' || stem === 'сороков' ? (kase === 'nom' ? 'ое' : e) : e}`);
  const head = n - (n % 100);
  const t = n % 100;
  let last;
  if (t === 0) {
    if (n % 1000 === 0) return `${n === 1000 ? '' : `${cardinal(n / 1000).replace(/один$/, '').replace(/два$/, 'двух').trim()}`}тысячн${e}`.replace(/^ /, '');
    const th = n - (n % 1000);
    return `${th ? `${cardinal(th)} ` : ''}${ORD_HUNDREDS[Math.floor((n % 1000) / 100)]}${e}`;
  }
  const pre = head ? cardinal(head) : '';
  if (t >= 10 && t < 20) last = end(ORD_TEENS[t - 10]);
  else if (t % 10 === 0) last = end(ORD_TENS[t / 10]);
  else last = `${TENS[Math.floor(t / 10)] ? `${TENS[Math.floor(t / 10)]} ` : ''}${end(ORD_UNITS[t % 10])}`;
  return `${pre ? `${pre} ` : ''}${last}`;
}
const ordinalGen = (n) => ordinal(n, 'gen');

const FEMININE = /^(ноч|минут|секунд|недел|задач|ошибк|фраз|строк|страниц|тысяч|версии|версия|ветк|модел|запис|программ|вкладк|картинк|папк|копи|минуты|секунды)/i;
const UNITS = {
  '%': ['процент', 'процента', 'процентов'],
  'гб': ['гигабайт', 'гигабайта', 'гигабайт'], 'gb': ['гигабайт', 'гигабайта', 'гигабайт'],
  'мб': ['мегабайт', 'мегабайта', 'мегабайт'], 'mb': ['мегабайт', 'мегабайта', 'мегабайт'],
  'кб': ['килобайт', 'килобайта', 'килобайт'], 'тб': ['терабайт', 'терабайта', 'терабайт'],
  'гц': ['герц', 'герца', 'герц'], 'мс': ['миллисекунда', 'миллисекунды', 'миллисекунд'],
  'с': ['секунда', 'секунды', 'секунд'], 'сек': ['секунда', 'секунды', 'секунд'], 'мин': ['минута', 'минуты', 'минут'],
  'ч': ['час', 'часа', 'часов'], '°c': ['градус', 'градуса', 'градусов'], '°': ['градус', 'градуса', 'градусов'],
  'вт': ['ватт', 'ватта', 'ватт'], 'км': ['километр', 'километра', 'километров'], 'м': ['метр', 'метра', 'метров'],
  'руб': ['рубль', 'рубля', 'рублей'], '₽': ['рубль', 'рубля', 'рублей'], '$': ['доллар', 'доллара', 'долларов'],
};
const FEM_UNITS = new Set(['мс', 'с', 'сек', 'мин']);
const MONTHS = '(января|февраля|марта|апреля|мая|июня|июля|августа|сентября|октября|ноября|декабря)';

// spoken forms of names she meets in work (Latin and abbreviations read letter by letter go wrong)
const SAY = [
  [/\bllama\.cpp\b/gi, 'лама си-пи-пи'], [/\bGitHub\b/gi, 'гитхаб'], [/\bYouTube\b/gi, 'ютуб'], [/\bOllama\b/gi, 'оллама'],
  [/\bObsidian\b/gi, 'обсидиан'], [/\bTelegram\b/gi, 'телеграм'], [/\bGoogle\b/gi, 'гугл'], [/\bWindows\b/gi, 'виндоус'],
  [/\bAndroid\b/gi, 'андроид'], [/\bClaude\b/gi, 'клод'], [/\bCodex\b/gi, 'кодекс'], [/\bGemini\b/gi, 'джемини'],
  [/\bDocker\b/gi, 'докер'], [/\bTermux\b/gi, 'термукс'], [/\bTor\b/g, 'тор'], [/\bVPN\b/g, 'ви-пи-эн'],
  [/\bGPU\b/g, 'джи-пи-ю'], [/\bCPU\b/g, 'процессор'], [/\bVRAM\b/g, 'видеопамять'], [/\bRAM\b/g, 'оперативка'],
  [/\bAPI\b/g, 'эй-пи-ай'], [/\bAPK\b/g, 'а-пэ-ка'], [/\bUSB\b/g, 'ю-эс-би'], [/\bSSH\b/g, 'эс-эс-аш'],
  [/(^|[^А-Яа-яЁё])ПК(?![А-Яа-яЁё])/g, '$1пэ-ка'], [/(^|[^А-Яа-яЁё])ОЗУ(?![А-Яа-яЁё])/g, '$1о-зэ-у'],
];

function sayNumber(raw, next) {
  if (/[.,]\d/.test(raw)) {
    const [i, f] = raw.split(/[.,]/);
    const frac = ['', 'десятых', 'сотых', 'тысячных'][Math.min(f.length, 3)] || '';
    const fracWord = f.length === 1 && Number(f) === 1 ? 'десятая' : f.length === 2 && Number(f) % 10 === 1 && Number(f) !== 11 ? 'сотая' : frac;
    return `${cardinal(Number(i), { fem: true })} ${plural(Number(i), ['целая', 'целых', 'целых'])} ${cardinal(Number(f), { fem: true })} ${fracWord}`;
  }
  return cardinal(Number(raw), { fem: FEMININE.test(next || '') });
}

/** Text as she should say it. */
function forSpeech(text) {
  let s = String(text || '');
  s = s.replace(/```[\s\S]*?```/g, ' ')          // code blocks
    .replace(/`[^`\n]*`/g, ' ')                   // inline code
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')      // markdown links: their words
    .replace(/https?:\/\/\S+/g, ' ')              // bare links
    .replace(/[*_#>~|]/g, '')
    .replace(/\p{Extended_Pictographic}/gu, '');
  for (const [re, word] of SAY) s = s.replace(re, word);
  s = s.replace(/(^|[\s;:])\d{1,2}[).]\s/g, '$1'); // list numbering «1) голос»
  s = s.replace(/\b\d{1,3}(?:[   ]\d{3})+\b/g, (m) => m.replace(/[   ]/g, '')); // «1 500 000»
  // identifiers like fix/yt-cookies or capri_desktop: their words, not their punctuation
  s = s.replace(/\b[A-Za-z][\w-]*(?:[/_][\w-]+)+\b/g, (m) => m.replace(/[/_-]+/g, ' '));
  // dates: «2 декабря» -> «второго декабря»; years: «2026 года» -> «две тысячи двадцать шестого года»
  // the day is «второе декабря», but «до / с / после второго декабря»
  s = s.replace(new RegExp(`(^|[^А-Яа-яЁё])((?:до|с|со|от|после|около|кроме|начиная с)\\s+)?(\\d{1,2})\\s+${MONTHS}`, 'gi'),
    (_m, p, prep, d, mon) => `${p}${prep || ''}${ordinal(Number(d), prep ? 'gen' : 'nom')} ${mon}`);
  // \b does not see Cyrillic: «2026 года» -> «…шестого года», «в 1990 году» -> «…девяностом году»
  s = s.replace(/\b(\d{4})\s+(года|году)(?![А-Яа-яЁё])/g, (_m, y, w) => `${ordinal(Number(y), w === 'году' ? 'prep' : 'gen')} ${w}`);
  // time 23:45 -> «двадцать три сорок пять» (00 minutes: «ровно»)
  s = s.replace(/\b([01]?\d|2[0-3]):([0-5]\d)\b/g, (_m, h, mm) => `${cardinal(Number(h))} ${mm === '00' ? 'ноль-ноль' : (mm[0] === '0' ? `ноль ${cardinal(Number(mm))}` : cardinal(Number(mm)))}`);
  // ".107" style host numbers: «точка сто семь»
  s = s.replace(/(^|\s)\.(\d+)\b/g, (_m, p, d) => `${p}точка ${cardinal(Number(d))}`);
  // numbers with units: 12,4 ГБ / 18% / 5 мин
  s = s.replace(/(\d+(?:[.,]\d+)?)\s?(%|°c|°|₽|\$|гб|мб|кб|тб|gb|mb|гц|мс|сек|мин|руб|вт|км|ч|с|м)(?![A-Za-zА-Яа-яЁё])/gi, (_m, num, unit) => {
    const u = unit.toLowerCase();
    const forms = UNITS[u];
    if (/[.,]\d/.test(num)) return `${sayNumber(num)} ${forms[1]}`; // a fraction takes the genitive singular
    const n = Number(num);
    const fem = FEM_UNITS.has(u);
    return `${cardinal(n, { fem })} ${plural(n, forms)}`;
  });
  // the rest of the numbers, with the gender of the next word
  s = s.replace(/(\d+(?:[.,]\d+)?)(\s+)([А-Яа-яЁё]*)/g, (_m, num, sp, next) => `${sayNumber(num, next)}${sp}${next}`);
  s = s.replace(/\d+/g, (m) => cardinal(Number(m)));
  return s.replace(/\s+([,.!?;:…])/g, '$1').replace(/\s+/g, ' ').trim();
}

module.exports = { forSpeech, cardinal, ordinal, ordinalGen, plural };
