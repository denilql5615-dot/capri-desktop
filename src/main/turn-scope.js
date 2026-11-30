'use strict';

// The passport of one turn (decision 2026-11-30, Obsidian GENESIS/Решения.md): which memory branch it
// belongs to and where its material came from. Built only from trusted inputs (the mode the phone or the
// PC chat is in, the Tor node a tool used); words in the text never change it. Memory, the brain and the
// cloud exit read this instead of a Tor quarantine.
//
//   branch: 'general' | 'private' | 'nsfw'   — the memory tree this turn reads from and writes to
//   tor:    true when Tor material is (or may be) in the turn — always lives in the private branch
//   ephemeral: a temporary chat — reads nothing, writes nothing
const BRANCHES = Object.freeze(['general', 'private', 'nsfw']);

function scopeOf({ mode = '', localMode = '', privateMode = false, ephemeral = false, source = '', tor = false } = {}) {
  const m = String(localMode || mode || '').trim().toLowerCase();
  const viaTor = tor === true || m === 'tor' || source === 'tor';
  const branch = viaTor || privateMode === true || m === 'private' || source === 'vault'
    ? 'private'
    : m === 'nsfw' ? 'nsfw' : 'general';
  return Object.freeze({ branch, tor: viaTor, ephemeral: ephemeral === true });
}

// Tor material entered the turn (a tool went through the Tor node): it now belongs to the private branch.
function withTor(scope) {
  return scopeOf({ ephemeral: scope?.ephemeral === true, tor: true });
}

function isScope(value) {
  return Boolean(value) && typeof value === 'object' && BRANCHES.includes(value.branch)
    && typeof value.tor === 'boolean' && typeof value.ephemeral === 'boolean';
}

module.exports = { BRANCHES, scopeOf, withTor, isScope };
