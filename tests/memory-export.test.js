'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createMemoryExport, parseVerdict } = require('../src/main/memory-export');

function makeStore() {
  let rows = [];
  return { read: () => rows.map((r) => ({ ...r })), write: (next) => { rows = next.map((r) => ({ ...r })); }, peek: () => rows };
}

test('memory export: the judge proposes a cleaned fact, nothing reaches the common memory without a yes', async () => {
  const store = makeStore();
  const written = [];
  let n = 0;
  const replies = [
    JSON.stringify({ share: true, text: 'Перед открытием незнакомого форума проверять его по базе ловушек.', reason: 'общее правило' }),
    JSON.stringify({ share: false, text: '', reason: 'личное' }),
  ];
  const ex = createMemoryExport({
    store,
    callModel: async () => replies[n++],
    writeCommon: (card) => { written.push(card); return ['card.md']; },
    uuid: () => `id-${n}`,
  });

  const p = await ex.propose({ branch: 'private', title: 'Ханипоты', text: 'Форум кобальт77 — ловушка; перед входом проверять по базе.' });
  assert.equal(p.text, 'Перед открытием незнакомого форума проверять его по базе ловушек.');
  assert.equal(await ex.propose({ branch: 'private', title: 'Личное', text: 'интимное' }), null); // judge said no
  assert.equal(await ex.propose({ branch: 'nsfw', title: 'Сцена', text: 'сцена' }), null); // 18+ never proposed
  assert.equal(written.length, 0);
  assert.equal(ex.list().length, 1);

  // his yes moves exactly the text he approved (here edited)
  const ok = ex.decide({ id: p.id, decision: 'approve', text: 'Проверять незнакомые форумы по базе ловушек.' });
  assert.equal(ok.ok, true);
  assert.deepEqual(written, [{ title: 'Ханипоты', text: 'Проверять незнакомые форумы по базе ловушек.' }]);
  assert.equal(ex.list().length, 0);
  assert.equal(ex.decide({ id: p.id, decision: 'approve' }).ok, false);
});

test('memory export: reject drops the proposal, a broken judge answer proposes nothing', async () => {
  const store = makeStore();
  const ex = createMemoryExport({ store, callModel: async () => JSON.stringify({ share: true, text: 'правило' }), writeCommon: () => { throw new Error('must not write'); }, uuid: () => 'x' });
  await ex.propose({ branch: 'private', title: 't', text: 'факт' });
  assert.deepEqual(ex.decide({ id: 'x', decision: 'reject' }), { ok: true, decision: 'reject' });
  assert.equal(ex.list().length, 0);
  assert.equal(parseVerdict('не json'), null);
  assert.equal(parseVerdict({ share: true, text: '   ' }), null);
  assert.equal(parseVerdict({ share: 'yes', text: 'a' }), null);
});
