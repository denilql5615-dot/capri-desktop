'use strict';

// Your chats with her, kept for her Chats window (chats.html): every message, in conversations split
// by a long pause or by "Forget our conversations". Her memory for answering is memory.json; this is
// only for you to read back. On this PC, in her data folder (chats.json), never sent anywhere.

const fs = require('node:fs');

const GAP_MS = 30 * 60 * 1000; // a pause this long: the next message starts a new chat
const MAX_CHATS = 200;
const MAX_MESSAGES = 400;      // in one chat
const MAX_CHARS = 4000;        // in one message

function read(file) {
  try {
    const store = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Array.isArray(store?.chats) ? store : { chats: [] };
  } catch {
    return { chats: [] };
  }
}

function write(file, store) {
  try {
    fs.writeFileSync(file, JSON.stringify(store));
  } catch (err) {
    console.error('[capri] could not save her chats:', err.message);
  }
}

// One message more ({ role, content }), in the last chat or a new one. Returns the store.
function add(store, message, now = Date.now()) {
  const content = String(message?.content || '').trim().slice(0, MAX_CHARS);
  if (!content || !['user', 'assistant'].includes(message?.role)) return store;
  // where it was said: 'phone' (the bridge, phone.js) or the PC; each has chats of its own ("Forget our
  // conversations" is the PC's)
  const via = ['phone', 'agent'].includes(message?.via) ? message.via : undefined;
  let last = store.chats.findLast((chat) => chat.via === via);
  if (!last || (!via && store.fresh) || now - last.updated > GAP_MS || last.messages.length >= MAX_MESSAGES) {
    last = { id: `${now.toString(36)}${Math.random().toString(36).slice(2, 6)}`, started: now, updated: now, messages: [], ...(via && { via }) };
    store.chats.push(last);
    if (!via) delete store.fresh;
  }
  const thinking = typeof message?.thinking === 'string' ? message.thinking.trim().slice(0, 24000) : '';
  const model = typeof message?.model === 'string' && message.model.trim() ? message.model.trim().slice(0, 120) : '';
  const effort = typeof message?.effort === 'string' && message.effort.trim() ? message.effort.trim().slice(0, 32) : '';
  const toolSteps = Array.isArray(message?.toolSteps) && message.toolSteps.length
    ? message.toolSteps.slice(0, 24).map((s) => ({
      label: String(s?.label || '').slice(0, 120),
      state: String(s?.state || 'done').slice(0, 24),
      ...(s?.target ? { target: String(s.target).slice(0, 120) } : {}),
    })).filter((s) => s.label)
    : null;
  last.messages.push({
    role: message.role,
    content,
    at: now,
    ...(thinking && { thinking }),
    ...(model && { model }),
    ...(effort && { effort }),
    ...(toolSteps?.length && { toolSteps }),
  });
  last.updated = now;
  if (store.chats.at(-1) !== last) store.chats.push(...store.chats.splice(store.chats.indexOf(last), 1)); // newest last
  store.chats = store.chats.slice(-MAX_CHATS);
  return store;
}

// "Forget our conversations": she forgets, the next message starts a new chat here
function cut(store) {
  store.fresh = true;
  return store;
}

// "Continue" on an old chat in her window: it becomes the one she talks in, newest in the list
function resume(store, id, now = Date.now()) {
  const at = store.chats.findIndex((chat) => chat.id === id);
  if (at === -1) return null;
  const [chat] = store.chats.splice(at, 1);
  chat.updated = now;
  delete chat.via; // a phone chat continued here goes on on the PC
  store.chats.push(chat);
  delete store.fresh;
  return chat;
}

// A chat deleted from her window; the one she's talking in: the next message starts a new one
function remove(store, id, now = Date.now()) {
  const live = current(store, now);
  store.chats = store.chats.filter((chat) => chat.id !== id);
  if (id === live) store.fresh = true;
  return store;
}

// Back from the bin, in its place by time (newest last)
function restore(store, chat) {
  if (!chat?.id || store.chats.some((c) => c.id === chat.id)) return store;
  const at = store.chats.findIndex((c) => (c.updated || 0) > (chat.updated || 0));
  store.chats.splice(at === -1 ? store.chats.length : at, 0, chat);
  return store;
}

function rename(store, id, title) {
  const chat = store.chats.find((item) => item.id === id);
  if (!chat) return null;
  const clean = String(title || '').replace(/\s+/g, ' ').trim().slice(0, 120);
  if (clean) chat.customTitle = clean;
  else delete chat.customTitle;
  return chat;
}

function setPinned(store, id, pinned) {
  const chat = store.chats.find((item) => item.id === id);
  if (!chat) return null;
  if (pinned) chat.pinned = true;
  else delete chat.pinned;
  return chat;
}

function setArchived(store, id, archived) {
  const chat = store.chats.find((item) => item.id === id);
  if (!chat) return null;
  if (archived) chat.archived = true;
  else delete chat.archived;
  return chat;
}

function fork(store, id, now = Date.now()) {
  const source = store.chats.find((item) => item.id === id);
  if (!source) return null;
  const forked = {
    id: `${now.toString(36)}${Math.random().toString(36).slice(2, 6)}`,
    started: now,
    updated: now,
    messages: (source.messages || []).map((m) => ({ ...m })),
    ...(source.via && { via: source.via }),
    ...(source.customTitle && { customTitle: `${source.customTitle} (копия)`.slice(0, 120) }),
  };
  store.chats.push(forked);
  if (!forked.via) delete store.fresh;
  store.chats = store.chats.slice(-MAX_CHATS);
  return forked;
}

// The chat your next message goes into, if it's still going (null: the next one starts a new chat)
function current(store, now = Date.now()) {
  const last = store.chats.findLast((chat) => !chat.via); // the PC's: phone chats go on by themselves
  return last && !store.fresh && now - last.updated <= GAP_MS && last.messages.length < MAX_MESSAGES ? last.id : null;
}

// The list for her window, newest first: titled by what you said first
function list(store, now = Date.now()) {
  return { current: current(store, now), chats: listed(store) };
}

function listed(store) {
  return store.chats.slice().reverse().map((chat) => {
    const first = chat.messages.find((m) => m.role === 'user') || chat.messages[0];
    const autoTitle = `${chat.via === 'phone' ? 'Телефон · ' : ''}${String(first?.content || '…').replace(/\s+/g, ' ').slice(0, 80)}`;
    return {
      id: chat.id,
      started: chat.started,
      updated: chat.updated,
      count: chat.messages.length,
      title: chat.customTitle || autoTitle,
      ...(chat.customTitle && { customTitle: chat.customTitle }),
      pinned: Boolean(chat.pinned),
      archived: Boolean(chat.archived),
      messages: chat.messages,
      ...(chat.via && { via: chat.via }),
    };
  });
}

module.exports = { GAP_MS, read, write, add, cut, resume, remove, restore, rename, setPinned, setArchived, fork, current, list };
