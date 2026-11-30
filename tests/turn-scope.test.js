'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { scopeOf, withTor, isScope } = require('../src/main/turn-scope');

test('turn scope: branch and Tor come from the mode and the source, never from words', () => {
  assert.deepEqual({ ...scopeOf({}) }, { branch: 'general', tor: false, ephemeral: false });
  assert.equal(scopeOf({ localMode: 'private' }).branch, 'private');
  assert.equal(scopeOf({ privateMode: true }).branch, 'private');
  assert.equal(scopeOf({ source: 'vault' }).branch, 'private');
  assert.deepEqual({ ...scopeOf({ localMode: 'tor' }) }, { branch: 'private', tor: true, ephemeral: false });
  assert.equal(scopeOf({ localMode: 'nsfw' }).branch, 'nsfw');
  assert.equal(scopeOf({ localMode: 'task' }).branch, 'general');
  assert.equal(scopeOf({ mode: 'chat', ephemeral: true }).ephemeral, true);
  assert.ok(Object.isFrozen(scopeOf({})));
});

test('turn scope: Tor material moves a turn into the private branch, keeping a temporary chat temporary', () => {
  assert.deepEqual({ ...withTor(scopeOf({ localMode: 'nsfw' })) }, { branch: 'private', tor: true, ephemeral: false });
  assert.equal(withTor(scopeOf({ ephemeral: true })).ephemeral, true);
  assert.equal(isScope(scopeOf({})), true);
  assert.equal(isScope({ branch: 'secret', tor: false, ephemeral: false }), false);
});
