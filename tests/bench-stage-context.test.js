'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { stageContextLine } = require('../scripts/bench-6models-live');

test('bench: every stage context reaches the model, not only T08', () => {
  assert.equal(stageContextLine('R07', { context: 'Квитанция: NOT_SAVED' }), 'Данные тестового сценария: Квитанция: NOT_SAVED\n');
  assert.match(stageContextLine('T08', { context: 'журнал' }), /^Данные тестового сценария: журнал\nСверь данные/);
  assert.equal(stageContextLine('M01', {}), '');
});

test('bench: the D, R and T fixtures carry context on their stages', () => {
  const dir = path.join(__dirname, 'fixtures');
  const cases = fs.readdirSync(dir).filter((n) => /^bench-altair-.+\.json$/.test(n))
    .flatMap((n) => JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8')).cases || []);
  const withContext = cases.filter((c) => (c.stages || []).some((s) => s.context)).map((c) => c.id[0]);
  for (const b of ['D', 'R', 'T']) assert.ok(withContext.filter((x) => x === b).length >= 12, b);
});
