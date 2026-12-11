'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const notes = require('../src/main/notes');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'capri-notes-'));

test('semantic Obsidian search finds a saved Russian synonym and preserves memory bounds', async (t) => {
  const vault = tmp();
  t.after(() => fs.rmSync(vault, { recursive: true, force: true }));
  const dir = path.join(vault, 'Capri');
  const query = 'Мне нужно записаться к зубному. Когда и куда идти?';
  const saved = notes.indexKnowledgeFacts({
    dir, source: 'chat_save', facts: [{ topic: 'Врач', text: 'Мой стоматолог — доктор Шарипова, вторник после 15:00.' }],
  });
  fs.writeFileSync(path.join(vault, 'Tor.md'), '---\nsource: tor\n---\nЧужой стоматолог');
  fs.writeFileSync(path.join(vault, 'Vault.md'), '---\nbranch: private\n---\nПриватный стоматолог');
  fs.mkdirSync(path.join(dir, notes.RAW_DIR), { recursive: true });
  fs.writeFileSync(path.join(dir, notes.RAW_DIR, 'Чат.md'), 'Черновой стоматолог');
  const requests = [];
  let online = true;
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    assert.match(url, /^http:\/\/127\.0\.0\.1:11434\/api\//);
    if (url.endsWith('/ps')) return Response.json({ models: [] });
    const { input, options } = JSON.parse(opts.body);
    requests.push(...input);
    assert.equal(options.num_gpu, 0);
    if (!online) throw new Error('offline');
    return Response.json({ embeddings: input.map((part) => /search_query|Шарипова/.test(part) ? [1, 0] : [0, 1]) });
  });

  assert.deepEqual(notes.searchVault(dir, query), []);
  const pending = notes.indexVaultSemantic(dir, saved);
  assert.ok(pending);
  assert.deepEqual(await notes.searchVaultSemantic(dir, query), []);
  assert.equal(requests.length, 0);
  await pending;
  const [hit] = await notes.searchVaultSemantic(dir, query);
  assert.match(hit.text, /Шарипова/);
  assert.equal(hit.factors.semantic, 1);
  assert.ok(requests.every((input) => !/Чужой|Приватный|Черновой/.test(input)));
  const sent = requests.length;
  assert.deepEqual(await notes.searchVaultSemantic(dir, query, 3, { exactTitle: true }), []);
  assert.equal(requests.length, sent);

  online = false;
  assert.equal((await notes.searchVaultSemantic(dir, 'Шарипова'))[0].title, 'Врач');
});

test('planner notes: their own branch next to Capri/, a number for a taken title, an index linking them', () => {
  const vault = tmp();
  const dir = path.join(vault, 'Capri');
  const at = Date.parse('2026-11-04T10:00:00Z');
  assert.equal(notes.writePlanNote(dir, { title: 'Идея: игра', notes: 'Кошка-навигатор', createdAt: at }), 'Планировщик/Идея игра.md');
  assert.equal(notes.writePlanNote(dir, { title: 'Идея: игра', notes: '', createdAt: at }), 'Планировщик/Идея игра (2).md');
  const folder = path.join(vault, 'Планировщик');
  assert.match(fs.readFileSync(path.join(folder, 'Идея игра.md'), 'utf8'), /тип: заметка планировщика[\s\S]*Кошка-навигатор[\s\S]*\[\[_Планировщик\]\]/);
  const index = fs.readFileSync(path.join(folder, '_Планировщик.md'), 'utf8');
  assert.match(index, /\[\[Идея игра\]\] — Кошка-навигатор/);
  assert.match(index, /\[\[Идея игра \(2\)\]\] — Идея: игра/);
  assert.equal(fs.existsSync(dir), false); // her own memory untouched
  fs.rmSync(vault, { recursive: true, force: true });
});

test('a fact becomes a note, an update keeps its date of birth, the index lists them by kind', () => {
  const dir = tmp();
  assert.equal(notes.write(dir, { title: 'Проект GENESIS', type: 'проект', text: 'Ты делаешь Капри.' }, '2026-11-01'), 'Проект GENESIS');
  notes.write(dir, { title: 'Проект GENESIS', type: 'проект', text: 'Ты делаешь Капри на базе Мочи.' }, '2026-11-03');
  notes.write(dir, { title: 'Имя: Даня', type: 'о тебе', text: 'Тебя зовут Даня.' }, '2026-11-03');
  const file = fs.readFileSync(path.join(dir, 'Проект GENESIS.md'), 'utf8');
  assert.match(file, /создано: 2026-11-01/);
  assert.match(file, /обновлено: 2026-11-03/);
  assert.match(file, /на базе Мочи/);
  assert.ok(fs.existsSync(path.join(dir, 'Имя Даня.md')), 'a colon is no good in a file name');
  const index = fs.readFileSync(path.join(dir, notes.INDEX), 'utf8');
  assert.match(index, /## О тебе[\s\S]*\[\[Имя Даня\]\][\s\S]*## Проект[\s\S]*\[\[Проект GENESIS\]\]/);
  assert.equal(notes.list(dir).length, 2, 'the index is not a note');
});

test('she has in mind her notes about you, and the ones that share words with what you said', () => {
  const list = [
    { title: 'Любит синтвейв', type: 'вкус', text: 'Тебе нравится синтвейв.', updated: '2026-11-01' },
    { title: 'Проект GENESIS', type: 'проект', text: 'Ты делаешь Капри.', updated: '2026-11-02' },
    { title: 'Имя', type: 'о тебе', text: 'Тебя зовут Даня.', updated: '2026-11-03' },
  ];
  const titles = (said) => notes.recall(list, said).map((n) => n.title);
  assert.deepStrictEqual(notes.recall(list, 'совсем другая тема', { matchedOnly: true }), []);
  assert(notes.recall(list, 'включи синтвейв', { matchedOnly: true }).some((n) => n.title === 'Любит синтвейв'));
  assert.deepEqual(titles('как там проекты?'), ['Проект GENESIS', 'Имя']);
  assert.deepEqual(titles('привет'), ['Имя']);
  assert.match(notes.prompt(notes.recall(list, 'включи синтвейв')), /- about the user, Любит синтвейв: Тебе нравится синтвейв\./);
  assert.equal(notes.prompt([]), '');
});

test('she reads only the best matching excerpts from the Obsidian vault', () => {
  const vault = tmp();
  const dir = path.join(vault, 'Capri');
  fs.mkdirSync(path.join(vault, 'GENESIS'));
  fs.mkdirSync(path.join(vault, '.obsidian'));
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(vault, 'GENESIS', 'Решения.md'), `# Решения\n\nРендерер Капри — Electron и Canvas.\nСледующая строка.\nЕщё строка.\n${'Подробности архива. '.repeat(55)}\nЛишняя строка.`);
  fs.writeFileSync(path.join(vault, 'Главная.md'), '# C.A.P.R.I\n\nКарта базы проекта Капри.');
  fs.writeFileSync(path.join(vault, '.obsidian', 'Секрет.md'), 'Рендерер секретный.');
  fs.writeFileSync(path.join(dir, 'Проект.md'), 'Капри использует другой рендерер.');

  const found = notes.searchVault(dir, 'какой рендерер у Капри?', 3);
  assert.deepEqual(found.map((n) => n.title), ['Проект', 'Решения', 'Главная']);
  assert.ok(found.every((n) => !n.file.startsWith('.obsidian')));
  assert.doesNotMatch(found[1].text, /Лишняя строка/);
  assert.match(notes.vaultPrompt(found), /Relevant excerpts[\s\S]*- Решения: # Решения Рендерер Капри/);
  assert.deepEqual(notes.searchVault(dir, ' решения ', 1, { exactTitle: true }).map((n) => n.title), ['Решения']);
  assert.deepEqual(notes.searchVault(dir, 'рендерер', 3, { exactTitle: true }), []);
});

test('her model\'s facts are checked; an answer that isn\'t JSON gives none', () => {
  assert.deepEqual(notes.parseFacts('{"facts":[{"title":"Кот","type":"о тебе","text":"У тебя кот."},{"title":"","type":"о тебе","text":"x"},{"title":"о тебе","type":"о тебе","text":"x"}]}'),
    [{ title: 'Кот', type: 'о тебе', text: 'У тебя кот.' }]);
  assert.deepEqual(notes.parseFacts('not json'), []);
  const [, user] = notes.extractMessages([{ role: 'user', content: 'у меня кот' }, { role: 'assistant', content: 'мяу' }], ['Имя']);
  assert.match(user.content, /already has: Имя[\s\S]*USER: у меня кот\nCAPRI: мяу/);
});

test('her notes go in the vault you opened last', () => {
  const appData = tmp();
  const [old, fresh] = [tmp(), tmp()];
  fs.mkdirSync(path.join(appData, 'obsidian'));
  fs.writeFileSync(path.join(appData, 'obsidian', 'obsidian.json'), JSON.stringify({ vaults: {
    a: { path: old, ts: 1, open: true },
    b: { path: fresh, ts: 2, open: true },
  } }));
  assert.equal(notes.dirOf({ appData, documents: 'X' }), path.join(fresh, 'Capri'));
  assert.equal(notes.dirOf({ notesDir: 'D:/mine', appData, documents: 'X' }), 'D:/mine');
});

test('searchVault excludes top-level pending_review quarantine folder', () => {
  const vault = tmp();
  const dir = path.join(vault, 'Capri');
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(path.join(vault, 'pending_review'), { recursive: true });
  fs.mkdirSync(path.join(vault, 'GENESIS'), { recursive: true });
  fs.writeFileSync(path.join(vault, 'pending_review', 'Карантин.md'), '# Карантин\n\nУникальный токен оникс42 из pending_review.');
  fs.writeFileSync(path.join(vault, 'GENESIS', 'Разрешено.md'), '# Разрешено\n\nУникальный токен оникс42 из проверенной заметки.');

  const found = notes.searchVault(dir, 'оникс42', 5);
  assert.deepEqual(found.map((n) => n.file), [path.join('GENESIS', 'Разрешено.md')]);
  assert.ok(found.every((n) => !n.file.toLowerCase().startsWith('pending_review')));
  fs.rmSync(vault, { recursive: true, force: true });
});

test('ordinary memory search and explicit history expose only their respective card statuses', (t) => {
  const vault = tmp();
  t.after(() => fs.rmSync(vault, { recursive: true, force: true }));
  const capri = path.join(vault, 'Capri');
  const entries = [
    ['10_СтВол/Ствол.md', '"verified"'],
    ['20_Крона/Крона.md', "'verified'"],
    ['20_Крона/Непроверенная.md', 'candidate'],
    ['10_СтВол/Без статуса.md', null],
    ['20_Крона/Устаревшая.md', 'stale'],
    ['90_Архив/Предыдущая.md', 'archived'],
    ['90_Архив/Черновик.md', 'candidate'],
    ['Pending_Review/Вложение/Карантин.md', 'archived'],
    ['GENESIS/Обычная заметка.md', 'archived'],
  ];
  for (const [relative, status] of entries) {
    const file = path.join(vault, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${status ? `---\nstatus: ${status}\n---\n` : ''}Тема контрольопала.\n`);
  }
  const titles = (options) => notes.searchVault(capri, 'контрольопала', 15, options).map(({ title }) => title).sort();
  assert.deepEqual(titles(), ['Крона', 'Обычная заметка', 'Ствол']);
  assert.deepEqual(titles({ history: true }), ['Предыдущая']);
});

test('private memory is available only through vaultOnly, and Tor notes stay excluded', (t) => {
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'Общее.md'), 'контрольрубин');
  fs.writeFileSync(path.join(dir, 'Приват.md'), '---\nsource: "vault"\n---\nконтрольрубин приват');
  fs.writeFileSync(path.join(dir, 'Исключено.md'), '---\nsource: tor\nvault: true\n---\nконтрольрубин исключено');
  assert.deepStrictEqual(notes.list(dir).map(note => note.title), ['Общее']);
  assert.deepStrictEqual(notes.searchVault(dir, 'контрольрубин').map(note => note.title), ['Общее']);
  assert.deepStrictEqual(notes.searchVault(dir, 'контрольрубин', 4, { vaultOnly: true }).map(note => note.title), ['Приват']);
});

test('private Vault searches its own root and surfaces an absent or shared Vault', (t) => {
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const common = path.join(dir, 'Common');
  const vault = path.join(dir, 'Private', 'Capri');
  fs.mkdirSync(common);
  fs.mkdirSync(vault, { recursive: true });
  fs.writeFileSync(path.join(common, 'Общее.md'), 'контрольрубин общаяметка');
  fs.writeFileSync(path.join(dir, 'Private', 'Сосед.md'), 'контрольрубин соседняяметка');
  fs.writeFileSync(path.join(vault, 'Приват.md'), 'контрольрубин приватнаяметка');
  assert.deepEqual(notes.searchPrivateVault(vault, common, 'контрольрубин').map(row => row.title), ['Приват']);
  assert.deepEqual(notes.searchVault(common, 'контрольрубин').map(row => row.title), ['Общее']);
  for (const invalid of ['', path.join(dir, 'Missing'), common, dir]) {
    assert.throws(() => notes.searchPrivateVault(invalid, common, 'контрольрубин'), /Приватный Vault недоступен/);
  }
});

test('private autosave and manual save share one transcript and never fall back to shared notes', (t) => {
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const common = path.join(dir, 'Common');
  const vault = path.join(dir, 'Private');
  fs.mkdirSync(common);
  fs.mkdirSync(vault);
  const id = '3d73e088-2a4e-4d41-befe-045cbb75e03e';
  const question = { role: 'user', content: 'Приватнаяметка' };
  const answer = { role: 'assistant', content: 'Синтетический ответ' };
  assert.equal(notes.savePrivateChat(vault, common, id, [question, answer], { append: true }), true);
  assert.equal(notes.savePrivateChat(vault, common, id, [question]), true);
  const file = path.join(vault, `altair-chat-${id}.json`);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), [question, answer]);
  assert.throws(() => notes.savePrivateChat(vault, common, id, [answer]), { status: 409 });
  assert.throws(() => notes.savePrivateChat(path.join(dir, 'Missing'), common, id, [question]), /Приватный Vault недоступен/);
  assert.throws(() => notes.savePrivateChat(common, common, id, [question]), /Приватный Vault недоступен/);
  assert.deepEqual(fs.readdirSync(common), []);
});

test('searchVault reconciles incomplete promotion journal before returning active or archive hits', (t) => {
  const { createVaultPromotionStore } = require('../src/main/memory-promotion');
  const vault = tmp();
  const journalDir = tmp();
  t.after(() => {
    fs.rmSync(vault, { recursive: true, force: true });
    fs.rmSync(journalDir, { recursive: true, force: true });
  });
  fs.mkdirSync(path.join(vault, '10_Ствол'), { recursive: true });
  fs.mkdirSync(path.join(vault, 'pending_review'), { recursive: true });
  fs.writeFileSync(
    path.join(vault, '10_Ствол', 'Порт.md'),
    '---\nid: card-port-1\nstatus: verified\nlayer: 10_ствол\ntopic: local-port\nsource: vault_doc\nlink: notes/old.md\nquote: порт 18080\n---\nТестовый порт макета ксилофон77: 18080.\n',
  );
  fs.writeFileSync(
    path.join(vault, 'pending_review', 'Порт-новый.md'),
    '---\nid: card-port-2\nstatus: candidate\nlayer: 10_ствол\ntopic: local-port\nsource: vault_doc\nlink: notes/new.md\nquote: порт 18090\n---\nТестовый порт макета ксилофон77: 18090.\n',
  );

  const crashingStore = createVaultPromotionStore({
    vaultDir: vault,
    journalDir,
    beforeDiskStep: (stage) => {
      if (stage === 'before_active_write') throw new Error('disk interrupted before active write');
    },
  });
  const pre = crashingStore.preview('card-port-2', 'card-port-1');
  assert.throws(() => crashingStore.confirm(pre, 'op-notes-wal'), /interrupted/);

  // Reconciler runs automatically inside searchVault when journalDir is passed
  const activeHits = notes.searchVault(path.join(vault, 'Capri'), 'ксилофон77', 5, { journalDir });
  assert.deepEqual(activeHits.map((h) => h.title), ['Порт-новый']);
  const archiveHits = notes.searchVault(path.join(vault, 'Capri'), 'ксилофон77', 5, { history: true, journalDir });
  assert.deepEqual(archiveHits.map((h) => h.title), ['Порт']);
});

test('searchPrivateVault includes plain markdown notes inside 10_Ствол and 20_Крона without verified status', (t) => {
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const common = path.join(dir, 'Common');
  const vault = path.join(dir, 'Private');
  fs.mkdirSync(path.join(common, '10_Ствол'), { recursive: true });
  fs.mkdirSync(path.join(vault, '10_Ствол'), { recursive: true });
  fs.mkdirSync(path.join(vault, '20_Крона'), { recursive: true });
  fs.writeFileSync(path.join(common, '10_Ствол', 'Непроверенное.md'), 'Обычная заметка топаз91 без статуса.');
  fs.writeFileSync(path.join(vault, '10_Ствол', 'ПриватСтвол.md'), 'Личная заметка топаз91 в стволе.');
  fs.writeFileSync(path.join(vault, '20_Крона', 'ПриватКрона.md'), 'Личная заметка топаз91 в кроне.');

  assert.deepEqual(notes.searchVault(common, 'топаз91'), []);
  assert.deepEqual(
    notes.searchPrivateVault(vault, common, 'топаз91').map((row) => row.title).sort(),
    ['ПриватКрона', 'ПриватСтвол'],
  );
});

test('searchVault and vaultPrompt preserve source file, date and recency priority rule', (t) => {
  const vault = tmp();
  t.after(() => fs.rmSync(vault, { recursive: true, force: true }));
  const capri = path.join(vault, 'Capri');
  fs.mkdirSync(path.join(vault, 'GENESIS'), { recursive: true });
  fs.writeFileSync(
    path.join(vault, 'GENESIS', 'Архитектура.md'),
    '---\nupdated: 2026-11-22\nsource: genesis_doc\n---\nМост использует порт 8770 для изумруд55.\n',
  );
  const hits = notes.searchVault(capri, 'изумруд55', 3);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].updated, '2026-11-22');
  assert.equal(hits[0].source, 'genesis_doc');
  const formatted = notes.vaultPrompt(hits);
  assert.match(formatted, /Fresh user corrections in the current chat and newer dated notes take priority/);
  assert.match(formatted, /\[источник: GENESIS[\\/]Архитектура\.md, дата: 2026-11-22\]/);
});

test('searchVault finds HZ-1 notes, prioritizes План ALTA title over Song of Ashes, and extracts up to 900 chars around match in middle of file', (t) => {
  const vault = tmp();
  t.after(() => fs.rmSync(vault, { recursive: true, force: true }));
  const capri = path.join(vault, 'Capri');
  fs.mkdirSync(capri, { recursive: true });
  fs.mkdirSync(path.join(vault, 'GENESIS', 'Altair', 'HZ-1'), { recursive: true });
  fs.mkdirSync(path.join(vault, 'ALTA'), { recursive: true });
  fs.mkdirSync(path.join(vault, 'Song of Ashes'), { recursive: true });

  const navHeader = Array.from({ length: 12 }, (_, idx) => `- [[Навигация ${idx + 1}]]`).join('\n');
  const paddingBefore = Array.from({ length: 12 }, (_, idx) => `Вводный абзац ${idx + 1}: общий контекст разработки без целевого кода.`).join('\n');
  const middleSection = [
    '## Целевой раздел HZ-1',
    'Мобильный чат Altair проходит ручную проверку HZ-1 на Xiaomi 13T Pro: облачный каталог моделей, история между провайдерами и переключение усилия.',
    'Дополнительная строка деталей для проверки расширенного окна сниппета до 900 знаков.',
  ].join('\n');
  const paddingAfter = Array.from({ length: 15 }, (_, idx) => `Хвостовой абзац ${idx + 1}: завершение документа.`).join('\n');

  fs.writeFileSync(
    path.join(vault, 'GENESIS', 'Altair', 'HZ-1', 'HZ-1 — паспорт.md'),
    `${navHeader}\n\n${paddingBefore}\n\n${middleSection}\n\n${paddingAfter}\n`,
  );
  fs.writeFileSync(
    path.join(vault, 'ALTA', 'План ALTA.md'),
    '# План ALTA\n\nОсновной план работы с игровыми студиями ALTA Alliance.\n',
  );
  fs.writeFileSync(
    path.join(vault, 'Song of Ashes', 'GDD демо.md'),
    '---\nupdated: 2026-11-22\n---\n# GDD демо\n\nПлан демонстрации игры упоминает партнёра ALTA в теле документа.\n',
  );

  const hzHits = notes.searchVault(capri, 'HZ-1', 3);
  assert.equal(hzHits.length, 1);
  assert.match(hzHits[0].file, /GENESIS[\\/]Altair[\\/]HZ-1[\\/]HZ-1 — паспорт\.md$/);
  assert.match(hzHits[0].text, /Целевой раздел HZ-1/);
  assert.match(hzHits[0].text, /Xiaomi 13T Pro/);
  assert.doesNotMatch(hzHits[0].text, /Навигация 1\]\]/);
  assert.ok(hzHits[0].text.length > 360 && hzHits[0].text.length <= 900);

  const altaHits = notes.searchVault(capri, 'План ALTA', 3);
  assert.equal(altaHits[0].file, path.join('ALTA', 'План ALTA.md'));
});

test('isSmallTalk skips only trivial replies and keeps short meaningful queries for Obsidian', () => {
  for (const trivial of ['', '   ', 'привет', 'привет!', 'ок', 'да', 'нет', 'спасибо', 'понял', 'ага', 'ладно', 'привет, как дела?']) {
    assert.equal(notes.isSmallTalk(trivial), true, `Expected small talk for "${trivial}"`);
  }
  for (const meaningful of ['HZ-1', 'План ALTA', 'v3', 'API', 'Altair', 'что по альта', '26B', 'E4B']) {
    assert.equal(notes.isSmallTalk(meaningful), false, `Expected meaningful query for "${meaningful}"`);
  }
});

test('prepareCloudObsidianMessages injects shared Obsidian only when safe and blocks private/useVault=false/Tor/secrets', (t) => {
  const vault = tmp();
  t.after(() => fs.rmSync(vault, { recursive: true, force: true }));
  const capri = path.join(vault, 'Capri');
  fs.mkdirSync(path.join(vault, 'GENESIS', 'Altair', 'HZ-1'), { recursive: true });
  fs.mkdirSync(capri, { recursive: true });
  fs.writeFileSync(
    path.join(vault, 'GENESIS', 'Altair', 'HZ-1', 'HZ-1 — паспорт.md'),
    '# HZ-1 — паспорт\n\nОбщий факт из базы по коду HZ-1.\n',
  );
  fs.writeFileSync(
    path.join(capri, 'Секрет.md'),
    '---\nsource: "vault"\n---\nПриватная заметка HZ-1 не должна уходить в облако.\n',
  );

  const baseMessages = [{ role: 'user', content: 'Что по HZ-1?' }];
  const enriched = notes.prepareCloudObsidianMessages(baseMessages, {
    dir: capri,
    useVault: true,
    hasSecret: (s) => /SECRET_TOKEN/.test(String(s || '')),
    messagesHaveTor: (rows) => rows.some((r) => /\.onion|\btor\b/i.test(String(r?.content || ''))),
  });
  assert.match(enriched[0].content, /Что по HZ-1\?/);
  assert.match(enriched[0].content, /Общий факт из базы по коду HZ-1/);
  assert.doesNotMatch(enriched[0].content, /Приватная заметка HZ-1/);

  assert.deepEqual(
    notes.prepareCloudObsidianMessages(baseMessages, { dir: capri, useVault: false }),
    baseMessages,
  );
  assert.deepEqual(
    notes.prepareCloudObsidianMessages(baseMessages, { dir: capri, torQuarantined: true }),
    baseMessages,
  );
  assert.deepEqual(
    notes.prepareCloudObsidianMessages([{ role: 'user', content: 'HZ-1 через tor' }], {
      dir: capri,
      messagesHaveTor: (rows) => rows.some((r) => /\btor\b/i.test(String(r?.content || ''))),
    }),
    [{ role: 'user', content: 'HZ-1 через tor' }],
  );
  for (const isolated of [{ ephemeral: true }, { privateMode: true }, { localOnly: true }, { mode: 'private' }, { mode: 'nsfw' }]) {
    assert.deepEqual(notes.prepareCloudObsidianMessages(baseMessages, { dir: capri, ...isolated }), baseMessages);
  }
  assert.deepEqual(
    notes.prepareCloudObsidianMessages([{ role: 'user', content: 'HZ-1 SECRET_TOKEN' }], {
      dir: capri,
      hasSecret: (s) => /SECRET_TOKEN/.test(String(s || '')),
    }),
    [{ role: 'user', content: 'HZ-1 SECRET_TOKEN' }],
  );
});

test('casual openers count as small talk, real questions do not', () => {
  const { isSmallTalk } = require('../src/main/notes');
  for (const t of ['как ты тама, я так попиздеть чутка зашол', 'йоу ты как?', 'халоу', 'как ты в целом?']) assert.equal(isSmallTalk(t), true, t);
  for (const t of ['йоу найди заметку про бригаду', 'как дела с проектом бригада', 'как ты думаешь, стоит ли брать rtx 5070', 'какая погода завтра']) assert.equal(isSmallTalk(t), false, t);
});

test('"стоит ли" is a real question, not small talk', () => {
  const { isSmallTalk } = require('../src/main/notes');
  assert.equal(isSmallTalk('Йоу, стоит ли брать RTX 5070?'), false);
});
