const test = require('node:test'); const assert = require('node:assert'); const { computeRuntime } = require('./calc.js');
test('one case', () => assert.equal(computeRuntime({ battery: { wh: 605 }, dod: 1, eff: 1, loads: [{ watts: 600 }] }).hhmm, '1:01'));
