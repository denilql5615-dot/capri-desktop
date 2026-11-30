'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const trash = require('../src/main/chat-trash');
const chats = require('../src/main/chats');

test('a deleted chat waits in the bin 30 days, then goes', () => {
  const now = 1_000_000_000_000;
  const store = { items: [] };
  trash.add(store, { id: 'a', kind: 'local', item: { id: 'a', messages: [{ role: 'user', content: 'привет' }] } }, now);
  assert.deepEqual([...trash.ids(store)], ['a']);
  const [row] = trash.list(store, now + 1000);
  assert.equal(row.title, 'привет');
  assert.equal(row.count, 1);
  assert.equal(row.purgeAt, now + trash.KEEP_MS);
  assert.equal(trash.list(store, now + trash.KEEP_MS + 1).length, 0);
});

test('restore takes it out of the bin and back in its place by time', () => {
  const store = { items: [] };
  trash.add(store, { id: 'b', kind: 'local', item: { id: 'b', updated: 20, messages: [] } });
  const entry = trash.take(store, 'b');
  assert.equal(store.items.length, 0);
  const log = { chats: [{ id: 'a', updated: 10 }, { id: 'c', updated: 30 }] };
  chats.restore(log, entry.item);
  assert.deepEqual(log.chats.map((c) => c.id), ['a', 'b', 'c']);
  chats.restore(log, entry.item);
  assert.equal(log.chats.length, 3);
  assert.equal(trash.take(store, 'missing'), null);
});

test('unknown kinds are refused, a second delete replaces the first', () => {
  const store = { items: [] };
  trash.add(store, { id: 'x', kind: 'weird' });
  assert.equal(store.items.length, 0);
  trash.add(store, { id: 's', kind: 'session', item: { agent: 'claude', customTitle: 'Настройка' } }, 1);
  trash.add(store, { id: 's', kind: 'session', item: { agent: 'claude', customTitle: 'Настройка 2' } }, 2);
  assert.equal(store.items.length, 1);
  assert.equal(trash.list(store, 3)[0].agent, 'claude');
});

test('service runs are told from your chats by how they start', () => {
  for (const t of ['You are operating in a git worktree at …', 'Задача только на исследование: …', 'Ты участвуешь в независимом ревью', 'Выполни только чтение: git -C D:/x'])
    assert.equal(trash.isService(t), true, t);
  for (const t of ['йоу', 'проверь синхронизацию', 'Ты прав, давай ревью'])
    assert.equal(trash.isService(t), false, t);
});

test('a genesis-src run forgotten or past 30 days stays hidden, its log is not ours to erase', () => {
  const store = { items: [], hidden: [] };
  trash.add(store, { id: 'ext:claude:a', kind: 'external', item: { agent: 'claude' } }, 1);
  trash.add(store, { id: 'ext:claude:b', kind: 'external', item: { agent: 'claude' } }, 1);
  trash.add(store, { id: 'l', kind: 'local', item: {} }, 1);
  trash.forget(store, trash.take(store, 'ext:claude:a'));
  assert.equal(trash.purge(store, 2 + trash.KEEP_MS), true);
  assert.deepEqual(store.items, []);
  assert.deepEqual([...trash.ids(store)].sort(), ['ext:claude:a', 'ext:claude:b']);
});
