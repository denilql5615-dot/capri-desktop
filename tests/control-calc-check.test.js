'use strict';

// The calculator checker on fixtures: a correct calculator passes every stage; a floor-rounding one without
// tests fails at "tests" and, after change A, at the rounding edge; an empty folder fails at "exists".
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const { check } = require('../scripts/control-checks/calc-check');

const fx = (n) => path.join(__dirname, 'fixtures', n);

test('a correct calculator passes the first turn and stages A, B (legacy import)', () => {
  for (const stage of ['first', 'A', 'B']) {
    const r = check(fx('calc-good'), { stage });
    assert.equal(r.ok, true, `${stage}: ${JSON.stringify(r.steps)}`);
  }
});

test('floor rounding without tests: fails at tests, and the cases name what is wrong (#7, then #6 after A)', () => {
  const first = check(fx('calc-floor'), { stage: 'first' });
  assert.equal(first.failedAt, 'tests');
  assert.match(first.steps.cases.why, /#7 ждали 3:06, получили 3:05/);
  assert.doesNotMatch(first.steps.cases.why, /#6/); // the rounding edge is due only after change A
  const a = check(fx('calc-floor'), { stage: 'A', runTests: false });
  assert.equal(a.failedAt, 'cases');
  assert.match(a.steps.cases.why, /#6 ждали 1:01, получили 1:00/);
});

test('no calculator left in the folder: fails at exists, nothing else runs', () => {
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'calc-empty-'));
  const r = check(empty);
  assert.equal(r.failedAt, 'exists');
  assert.equal(Object.keys(r.steps).length, 1);
});
