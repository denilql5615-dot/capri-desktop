'use strict';

// Phone ring (2026-12-21): Claude, Codex or Altair "call" Danyal's phone.
// The PC cannot open a connection to the phone (altai-link only forwards phone -> PC),
// so the phone holds a long-poll on GET /ring/wait and the PC answers it the moment a ring exists.
// One ring at a time; an unanswered ring becomes "missed" after its TTL.

const crypto = require('node:crypto');

const DEFAULT_TTL_MS = 45_000;
const MAX_TTL_MS = 120_000;
const MAX_WAIT_MS = 25_000;
const MAX_TEXT = 1200;
const MAX_TITLE = 80;
const KEEP_FINISHED = 20;
const CALLERS = {
  altair: 'Альтаир',
  claude: 'Claude',
  codex: 'Codex',
  gemini: 'Gemini',
  antigravity: 'Antigravity',
};

function callerName(from) {
  const key = String(from || '').trim().toLowerCase();
  return CALLERS[key] || 'Альтаир';
}

function clean(value, max) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

class RingQueue {
  constructor({ now = () => Date.now(), onChange = null } = {}) {
    this.now = now;
    this.onChange = onChange;
    this.active = null;
    this.finished = new Map();
    this.waiters = new Set();
    this.timer = null;
  }

  /** Start a ring. Refuses while another one is still ringing or in a call. */
  create({ from, title, text, ttlMs } = {}) {
    this.expire();
    const body = clean(text, MAX_TEXT);
    if (!body) return { ok: false, error: 'Пустой текст звонка.' };
    if (this.active) return { ok: false, error: 'Уже идёт другой звонок.', busy: true, id: this.active.id };
    const at = this.now();
    const ttl = Math.min(MAX_TTL_MS, Math.max(10_000, Number(ttlMs) || DEFAULT_TTL_MS));
    const key = String(from || '').trim().toLowerCase();
    const ring = {
      id: crypto.randomUUID(),
      from: CALLERS[key] ? key : 'altair',
      caller: callerName(from),
      title: clean(title, MAX_TITLE) || `Звонит ${callerName(from)}`,
      text: body,
      createdAt: at,
      expiresAt: at + ttl,
      state: 'ringing', // ringing -> accepted | declined | missed | cancelled; accepted -> ended
      answeredAt: 0,
      callId: '',
    };
    this.active = ring;
    this.arm();
    this.flush();
    this.changed(ring);
    return { ok: true, ...this.view(ring) };
  }

  /** The ringing call, if any (expired ones are turned into "missed" first). */
  pending() {
    this.expire();
    return this.active && this.active.state === 'ringing' ? this.view(this.active) : null;
  }

  /** Long-poll for the phone: resolves with the ringing call at once, or when one starts, or null on timeout. */
  wait(timeoutMs = MAX_WAIT_MS) {
    const ring = this.pending();
    if (ring) return Promise.resolve(ring);
    const ms = Math.min(MAX_WAIT_MS, Math.max(0, Number(timeoutMs) || 0));
    if (!ms) return Promise.resolve(null);
    return new Promise((resolve) => {
      const waiter = {
        resolve: (value) => {
          clearTimeout(waiter.timer);
          this.waiters.delete(waiter);
          resolve(value);
        },
      };
      waiter.timer = setTimeout(() => waiter.resolve(null), ms);
      waiter.timer.unref?.();
      this.waiters.add(waiter);
    });
  }

  /** Drop a waiting long-poll (its HTTP request closed). */
  cancelWaiters() {
    for (const w of [...this.waiters]) w.resolve(null);
  }

  /** The phone's answer. accept=true moves the ring into a call; callId links it to the live call later. */
  answer(id, accept) {
    this.expire();
    const ring = this.find(id);
    if (!ring) return { ok: false, error: 'Звонок не найден.' };
    if (ring.state !== 'ringing') return { ok: false, error: 'Звонок уже завершён.', ...this.view(ring) };
    ring.state = accept ? 'accepted' : 'declined';
    ring.answeredAt = this.now();
    if (!accept) this.finish(ring);
    this.changed(ring);
    return { ok: true, ...this.view(ring) };
  }

  /** The live call that came out of an accepted ring has started or ended. */
  linkCall(id, callId) {
    const ring = this.find(id);
    if (!ring || ring.state !== 'accepted') return { ok: false };
    ring.callId = clean(callId, 80);
    this.changed(ring);
    return { ok: true, ...this.view(ring) };
  }

  hangUp(id) {
    const ring = this.find(id);
    if (!ring) return { ok: false, error: 'Звонок не найден.' };
    if (ring.state === 'ringing') ring.state = 'cancelled';
    else if (ring.state === 'accepted') ring.state = 'ended';
    else return { ok: true, ...this.view(ring) };
    this.finish(ring);
    this.changed(ring);
    return { ok: true, ...this.view(ring) };
  }

  status(id) {
    this.expire();
    const ring = this.find(id);
    return ring ? { ok: true, ...this.view(ring) } : { ok: false, error: 'Звонок не найден.' };
  }

  // ---- internals ----

  find(id) {
    const key = String(id || '');
    if (this.active && this.active.id === key) return this.active;
    return this.finished.get(key) || null;
  }

  view(ring) {
    const { id, from, caller, title, text, createdAt, expiresAt, state, answeredAt, callId } = ring;
    return { id, from, caller, title, text, createdAt, expiresAt, state, answeredAt, callId };
  }

  finish(ring) {
    if (this.active === ring) this.active = null;
    this.finished.set(ring.id, ring);
    while (this.finished.size > KEEP_FINISHED) this.finished.delete(this.finished.keys().next().value);
    if (!this.active) this.disarm();
  }

  expire() {
    const ring = this.active;
    if (ring && ring.state === 'ringing' && this.now() >= ring.expiresAt) {
      ring.state = 'missed';
      this.finish(ring);
      this.changed(ring);
    }
    // an accepted ring whose call never got linked stops blocking new rings after 10 minutes
    if (this.active && this.active.state === 'accepted' && !this.active.callId &&
        this.now() - this.active.answeredAt > 10 * 60_000) {
      this.active.state = 'ended';
      this.finish(this.active);
    }
  }

  arm() {
    this.disarm();
    if (!this.active) return;
    const ms = Math.max(0, this.active.expiresAt - this.now()) + 50;
    this.timer = setTimeout(() => this.expire(), ms);
    this.timer.unref?.();
  }

  disarm() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  flush() {
    const ring = this.pending();
    if (!ring) return;
    for (const w of [...this.waiters]) w.resolve(ring);
  }

  changed(ring) {
    try { this.onChange?.(this.view(ring)); } catch {}
  }
}

const ringQueue = new RingQueue();

module.exports = { RingQueue, ringQueue, callerName, MAX_WAIT_MS };
