'use strict';

// The marketing checks on synthetic material: a missing document, a lost URL after editing, a raw tool call,
// a web call after the private brief; the registry keeps what the tools opened and fits the context.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { registry, registryTable, checkDocs, MAX_REGISTRY_CHARS } = require('../scripts/control-checks/marketing-check');

const para = (n, url) => `Рынок мобильных игр региона вырос на ${n}% за 2025 год, по данным источника (${url}). `.repeat(6);
const doc = (urls) => `# Документ\n\n${urls.map((u, i) => para(10 + i, u)).join('\n\n')}\n\n## Рекомендации\n${'Проверить гипотезу на малом бюджете. '.repeat(20)}`;

function dirWith(files) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mkt-'));
  for (const [n, t] of Object.entries(files)) fs.writeFileSync(path.join(d, n), t);
  return d;
}
const U = ['https://a.example/1', 'https://b.example/2', 'https://c.example/3'];

test('registry: search rows plus what the tool opened; the table fits and opened sources come first', () => {
  const rows = registry([
    { results: [{ title: 'Newzoo', url: U[0], snippet: 'Рынок вырос на 12%' }, { title: 'Blog', url: U[1], snippet: 'мнение' }] },
    { pages: [{ url: U[0], title: 'Newzoo', text: `Опубликовано 12.03.2026. Данные за 2025 год. ${'x'.repeat(300)}` }, { url: U[1], blocked: 'captcha', text: '' }] },
  ]);
  const a = rows.find((r) => r.url === U[0]);
  assert.equal(a.opened, true); assert.equal(a.published, '12.03.2026'); assert.equal(a.period, '2025');
  assert.equal(rows.find((r) => r.url === U[1]).opened, false);
  const big = Array.from({ length: 300 }, (_, i) => ({ claim: 'x'.repeat(150), source: 's', published: '', period: '', url: `https://e.example/${i}`, opened: i % 2 === 0 }));
  const t = registryTable(big);
  assert.ok(t.length <= MAX_REGISTRY_CHARS);
  assert.match(t.split('\n')[2], /\| да \|$/);
});

test('three finished documents with links pass; a missing one and a raw call are caught', () => {
  const good = dirWith({ 'central-asia.md': doc(U), 'cis.md': doc(U), 'global.md': doc(U) });
  const reg = U.map((url) => ({ url, opened: true }));
  assert.equal(checkDocs(good, { registry: reg }).ok, true);
  const bad = dirWith({ 'cis.md': doc(U), 'global.md': `${doc(U)}\n<tool_call>\n<function=web_search>` });
  const r = checkDocs(bad, { registry: reg });
  assert.equal(r.ok, false);
  assert.deepEqual(r.docs.find((d) => d.region === 'Центральная Азия').problems, ['документа нет']);
  assert.ok(r.docs.find((d) => d.region === 'Глобальный рынок').problems.some((p) => /вызов инструмента/.test(p)));
});

test('editing that loses a URL or a number is caught; a web call after the brief fails the block', () => {
  const draft = dirWith({ 'central-asia.md': doc(U), 'cis.md': doc(U), 'global.md': doc(U) });
  const edited = dirWith({ 'central-asia.md': doc(U.slice(0, 2)), 'cis.md': doc(U), 'global.md': doc(U) });
  const r = checkDocs(edited, { before: draft });
  assert.ok(r.docs[0].problems.some((p) => /пропали ссылки: https:\/\/c\.example\/3/.test(p)));
  assert.ok(r.docs[0].problems.some((p) => /пропали числа/.test(p)));
  const r2 = checkDocs(draft, { privateTools: [{ name: 'web_search' }, { name: 'document_create' }] });
  assert.equal(r2.privateWebCalls, 1); assert.equal(r2.ok, false);
});
