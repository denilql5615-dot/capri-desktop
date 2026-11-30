'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ActivityJournal, safeText } = require('../src/main/activity-journal');
const { publishContextActivity } = require('../src/main/activity-phase');

const ID = 'turn-0123456789';

test('the feed records actual plugin and skill activation as separate rows', () => {
  const journal = new ActivityJournal();
  const publish = (event) => journal.add(ID, event.id, event);
  publishContextActivity(publish, 'plugin', ['hookify']);
  publishContextActivity(publish, 'skill', ['ponytail']);
  publishContextActivity(publish, 'plugin', ['hookify']);
  assert.deepEqual(journal.read(ID).entries.map(({ kind, name, icon }) => [kind, name, icon]), [
    ['plugin', 'hookify', 'attach'], ['skill', 'ponytail', 'sparkle'],
  ]);
});

test('the journal upserts by key and a reconnect reads only what changed since its version', () => {
  const j = new ActivityJournal();
  j.begin(ID);
  j.add(ID, 'r1:turn', { kind: 'turn', agent: 'claude', group: 'claude', state: 'running' });
  j.add(ID, 'r1:t1', { kind: 'command', name: 'git', state: 'running', detail: { command: 'git status' } });
  const first = j.read(ID, 0);
  assert.equal(first.entries.length, 2);
  j.add(ID, 'r1:t1', { kind: 'command', name: 'git', state: 'done', detail: { output: 'clean' } });
  const later = j.read(ID, first.version);
  assert.deepEqual(later.entries.map((e) => [e.key, e.state]), [['r1:t1', 'done']]);
  assert.deepEqual(later.entries[0].detail, { output: 'clean' });
});

test('finish settles running steps, drops the trailing answer message and persists the chain', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'journal-'));
  const j = new ActivityJournal({ dir });
  j.begin(ID);
  j.add(ID, 'a', { kind: 'message', text: 'Смотрю файлы.' });
  j.add(ID, 'b', { kind: 'tool', name: 'Read', state: 'running' });
  j.add(ID, 'c', { kind: 'message', text: 'Готовый ответ' });
  j.finish(ID, 'stopped');
  const again = new ActivityJournal({ dir });
  const feed = again.read(ID, 0);
  assert.equal(feed.done, true);
  assert.deepEqual(feed.entries.map((e) => [e.key, e.state]), [['a', 'done'], ['b', 'stopped'], ['c', 'done']]);
  const done = new ActivityJournal({ dir });
  done.begin('turn-done-000001');
  done.add('turn-done-000001', 'm', { kind: 'message', text: 'Промежуточное' });
  done.add('turn-done-000001', 't', { kind: 'tool', name: 'Read', state: 'done' });
  done.add('turn-done-000001', 'ans', { kind: 'message', text: 'Ответ' });
  done.finish('turn-done-000001', 'done');
  assert.deepEqual(done.read('turn-done-000001').entries.map((e) => e.key), ['m', 't']);
});

test('an isolated turn keeps phases only and never reaches the disk', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'journal-'));
  const j = new ActivityJournal({ dir });
  j.begin(ID, { isolated: true });
  j.add(ID, 'p', { kind: 'phase', name: 'memory', state: 'done' });
  j.add(ID, 't', { kind: 'tool', name: 'tor_search', state: 'running', text: 'onion text', detail: {
    command: 'x', progress: { phase: 'search', text: 'onion progress', current: 1, total: 4 },
  } });
  assert.equal(j.read(ID).entries[1].detail, undefined);
  j.finish(ID);
  const entries = j.read(ID).entries;
  assert.deepEqual(entries.map((e) => [e.kind, e.name]), [['phase', 'memory'], ['tool', undefined]]);
  assert.ok(!JSON.stringify(entries).includes('onion'));
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('counter updates travel in the feed and disappear when the tool ends', () => {
  const journal = new ActivityJournal();
  const progress = { phase: 'generation', text: 'Рисую', current: 2, total: 5 };
  journal.add(ID, 'comfy', { kind: 'tool', state: 'running', detail: { progress } });
  assert.deepEqual(journal.read(ID).entries[0].detail.progress, progress);
  journal.add(ID, 'comfy', { kind: 'tool', state: 'done' });
  assert.equal(journal.read(ID).entries[0].detail.progress, undefined);
});

test('secrets are masked and long output keeps its tail', () => {
  assert.equal(safeText('key sk-abcdefghijklmnopqrstuv end'), 'key «скрыто» end');
  assert.equal(safeText('password=hunter22 ok'), '«скрыто» ok');
  assert.equal(safeText('x'.repeat(10) + 'END', 5, { tail: true }), '…xxEND');
  assert.equal(safeText('\u001b[31mred\u001b[0m'), 'red');
});

test('unknown kinds and bad ids are ignored', () => {
  const j = new ActivityJournal();
  assert.equal(j.begin('../x'), null);
  j.begin(ID);
  assert.equal(j.add(ID, 'k', { kind: 'eval', name: 'x' }), null);
  assert.equal(j.read('nothing-here-123'), null);
});

test('journal keeps icon, label, awaiting state, detail.tool/target/exitCode and caps output at 1500 chars', () => {
  const j = new ActivityJournal();
  j.begin(ID);
  j.add(ID, 'r1:term', {
    kind: 'command',
    name: 'terminal',
    icon: 'terminal',
    label: 'Терминал · git status',
    state: 'awaiting',
    detail: {
      tool: 'terminal_run',
      target: 'D:\\Capri\\capri-desktop',
      command: 'git status',
      exitCode: 0,
      output: 'A'.repeat(1600) + 'TAIL',
    },
  });
  const entry = j.read(ID, 0).entries[0];
  assert.equal(entry.icon, 'terminal');
  assert.equal(entry.label, 'Терминал · git status');
  assert.equal(entry.state, 'awaiting');
  assert.equal(entry.detail.tool, 'terminal_run');
  assert.equal(entry.detail.target, 'D:\\Capri\\capri-desktop');
  assert.equal(entry.detail.exitCode, 0);
  assert.ok(entry.detail.output.endsWith('TAIL'));
  assert.equal(entry.detail.output.length, 1501);
});

test('background steps stay running after finish, accept late updates, and isolate private turns', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capri-journal-bg-'));
  try {
    const j = new ActivityJournal({ dir });
    const pubId = 'bg-turn-01234567';
    j.begin(pubId);
    j.add(pubId, 'local:lora', { kind: 'tool', name: 'comfyui', logoId: 'onetrainer', background: true, state: 'running', detail: { progress: { phase: 'training', text: 'Эпоха 0 из 10' } } });
    j.finish(pubId, 'done');
    let snap = j.read(pubId, 0);
    assert.equal(snap.done, true);
    assert.equal(snap.pending, true);
    assert.equal(snap.entries[0].state, 'running');
    assert.equal(snap.entries[0].detail.progress.text, 'Эпоха 0 из 10');

    const updated = j.add(pubId, 'local:lora', { kind: 'tool', name: 'comfyui', background: true, state: 'done', label: 'LoRA готова', detail: { output: 'ok' } });
    assert.ok(updated);
    snap = j.read(pubId, 0);
    assert.equal(snap.pending, false);
    assert.equal(snap.entries[0].state, 'done');
    assert.equal(snap.entries[0].label, 'LoRA готова');
    const saved = JSON.parse(fs.readFileSync(path.join(dir, `${pubId}.json`), 'utf8'));
    assert.equal(saved.entries[0].state, 'done');

    const privId = 'bg-priv-01234567';
    j.begin(privId, { isolated: true });
    j.add(privId, 'local:1', { kind: 'tool', name: 'secret', background: true, state: 'running', detail: { input: 'onion' } });
    j.finish(privId, 'done');
    assert.equal(j.read(privId).pending, true);
    j.add(privId, 'local:1', { kind: 'tool', state: 'done' });
    assert.equal(j.read(privId).pending, false);
    assert.equal(fs.existsSync(path.join(dir, `${privId}.json`)), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
