'use strict';

// The chats bin: a deleted chat (her own, a hub session or a hidden genesis-src run) waits here 30 days,
// so a slip of the finger can be undone from the PC or the phone. On this PC only (chat-trash.json).

const fs = require('node:fs');
const path = require('node:path');

const KEEP_MS = 30 * 24 * 60 * 60 * 1000;
const KINDS = new Set(['local', 'session', 'external']);

// Service runs (subagents, worktree jobs, reviewers): kept, but out of the usual list
const SERVICE_RE = /^\s*(you are operating in a git worktree|you are a (?:code )?review|задача только на исследование|ты участвуешь в независимом|выполни только чтение|только чтение[:.]|read-only task|review the (?:following )?diff|ты — ревьюер|ты ревьюер)/i;
const isService = (title) => SERVICE_RE.test(String(title || ''));

function read(file) {
  try {
    const store = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!Array.isArray(store?.items)) return { items: [], hidden: [] };
    return { items: store.items, hidden: Array.isArray(store.hidden) ? store.hidden : [] };
  } catch {
    return { items: [], hidden: [] };
  }
}

function write(file, store) {
  const temp = path.join(path.dirname(file), `chat-trash-${process.pid}-${Date.now()}.tmp`);
  fs.writeFileSync(temp, JSON.stringify(store));
  fs.renameSync(temp, file);
}

// A genesis-src run can't be erased (its log is not ours): forgotten for good, it stays hidden
function forget(store, entry) {
  store.hidden ??= [];
  if (entry?.kind === 'external' && !store.hidden.includes(entry.id)) store.hidden.push(entry.id);
  return store;
}

// Past 30 days: gone. Returns true when something went (the caller saves).
function purge(store, now = Date.now()) {
  const before = store.items.length;
  store.items = store.items.filter((entry) => {
    const keep = now - (entry.deletedAt || 0) < KEEP_MS;
    if (!keep) forget(store, entry);
    return keep;
  });
  return store.items.length !== before;
}

function add(store, { id, kind, item }, now = Date.now()) {
  if (!id || !KINDS.has(kind)) return store;
  store.items = store.items.filter((entry) => entry.id !== id);
  store.items.push({ id, kind, deletedAt: now, item: item || {} });
  purge(store, now);
  return store;
}

// Out of the bin (to restore it, or gone for good): the entry, or null
function take(store, id) {
  const at = store.items.findIndex((entry) => entry.id === id);
  return at === -1 ? null : store.items.splice(at, 1)[0];
}

const ids = (store) => new Set([...store.items.map((entry) => entry.id), ...(store.hidden || [])]);

function titleOf(entry) {
  const item = entry.item || {};
  if (item.customTitle || item.title) return String(item.customTitle || item.title);
  const first = (item.messages || []).find((m) => m.role === 'user') || item.messages?.[0];
  return String(first?.content || 'Без названия').replace(/\s+/g, ' ').slice(0, 80);
}

// The bin for a window or the phone, newest first
function list(store, now = Date.now()) {
  purge(store, now);
  return store.items.slice().sort((a, b) => b.deletedAt - a.deletedAt).map((entry) => ({
    id: entry.id,
    kind: entry.kind,
    agent: entry.kind === 'local' ? 'local' : entry.item?.agent || '',
    title: titleOf(entry),
    deletedAt: entry.deletedAt,
    purgeAt: entry.deletedAt + KEEP_MS,
    count: Array.isArray(entry.item?.messages) ? entry.item.messages.length : entry.item?.count || 0,
  }));
}

module.exports = { KEEP_MS, isService, read, write, purge, forget, add, take, ids, list };
