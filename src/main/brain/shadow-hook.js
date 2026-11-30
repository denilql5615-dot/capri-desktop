'use strict';

// Passive shadow observer hook for Capri's local chat path. Off by default via cfg.brainShadow.
// Never throws on the reply path, never awaits disk I/O during chat:send, and never leaks text,
// paths, model names, error messages or renderer IDs into the journal.
const crypto = require('node:crypto');
const fsp = require('node:fs/promises');
const { CONFIG, createShadow } = require('./index');
const { createTaskBuffer } = require('./task-buffer');
const { openRotatingJournal, MAX_DAY_TIME_MS } = require('./rotating-journal');
const { freezeSnapshot } = require('./snapshot');
const { verdictOf } = require('./amygdala');
const { isJudgeableText } = require('./verdict-judge');

const NOOP_TURN = Object.freeze({ complete() {}, fail() {}, cancel() {}, torCancel() {}, wasTorCancelled: () => false });
const MAX_PENDING_WRITES = 64; // own publish chain is bounded too, not only the journal's queue
const DEFAULT_PENDING_TTL_MS = 120000;
const TOR_COOLDOWN_MS = 5 * 60 * 1000; // same as tor-guard's default; main.js passes the configured value
const PEEK_IDS = Object.freeze({
  event_id: '00000000-0000-4000-8000-000000000001',
  task_id: '00000000-0000-4000-8000-000000000002',
  source_id: '00000000-0000-4000-8000-000000000003',
});
const bit = (v) => (v === 1 ? 1 : 0);

// Fail-closed Tor screen over the WHOLE chat context (every role, every turn), not only the last
// message: any Tor/dark wording or .onion link anywhere, or a message shape we cannot read as text,
// means the turn is not observed. Predicates are injected (main passes tor.js).
function contextMentionsTor(messages, { wantsTor, onionLink }) {
  if (!Array.isArray(messages)) return true;
  for (const m of messages) {
    // her own system text (persona, the live status of the agents she watches, mood/language notes, brain
    // hints) is not Tor material: an agent's action named "Tor" there must not taint every turn
    if (m?.role === 'system') continue;
    const c = m?.content;
    let parts;
    if (typeof c === 'string') parts = [c];
    else if (Array.isArray(c)) {
      parts = [];
      for (const part of c) {
        if (typeof part === 'string') parts.push(part);
        else if (part && typeof part === 'object' && typeof part.text === 'string') parts.push(part.text);
        else if (!(part && typeof part === 'object' && part.type && part.type !== 'text')) return true;
      }
    } else if (c === undefined || c === null) parts = [];
    else return true;
    for (const text of parts) if (wantsTor(text) || onionLink(text)) return true;
  }
  return false;
}

function safeTime(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return 0;
  const t = Math.trunc(n);
  return Math.max(0, Math.min(MAX_DAY_TIME_MS, t));
}

function isAbort(err, signal) {
  return Boolean(signal?.aborted || err?.name === 'AbortError' || err?.code === 'ABORT_ERR' || err?.message === 'stopped');
}

function classifyError(err) {
  const code = String(err?.code || '').toUpperCase();
  const name = String(err?.name || '');
  if (code === 'ETIMEDOUT' || code === 'ESOCKETTIMEDOUT' || name === 'TimeoutError') return 'timeout';
  if (code === 'QUOTA' || err?.status === 429) return 'quota';
  if (code === 'ECONNREFUSED' || code === 'ENOTFOUND' || code === 'ECONNRESET' || code === 'GONE' || code === 'BUSY' || code === 'OFFLINE') return 'unavailable';
  if (code === 'ERR_INVALID_ARG_TYPE' || name === 'TypeError' || name === 'RangeError') return 'validation';
  return 'execution';
}

function createShadowHook({
  dir,
  now = Date.now,
  uuid = crypto.randomUUID,
  openJournal = openRotatingJournal,
  bufferOptions,
  pendingTtlMs = DEFAULT_PENDING_TTL_MS,
  torCooldownMs = TOR_COOLDOWN_MS,
  isTorActive,
  isChatTainted,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  onPendingChange,
  onVerdict,
  onSettle,
  verdictJudge,
  judgeChainTimeoutMs,
  preload = false,
} = {}) {
  const buffer = createTaskBuffer(bufferOptions);
  const counts = {
    published: 0,
    discarded: 0,
    observer_errors: 0,
    verified_pos: 0,
    verified_neg: 0,
    unverified: 0,
  };
  const activeTurns = new Set();
  const turnMeta = new WeakMap();
  const torCancelledTurns = new WeakSet();
  const heldTurns = new WeakSet(); // answered and waiting for a verdict: a later cancel means "no verdict", not "stopped"
  let pending = null;
  let lastNotifiedPending = false;
  let lastTorAt = null;
  let journal = null;
  let disabled = false;
  let closed = false;
  let closing = null;
  let writeChain = Promise.resolve();
  let judgeChain = Promise.resolve();
  let deferredJudge = null;
  let judgeEpoch = 0;
  let pendingWrites = 0;
  let memCore = createShadow();
  let memReady = !preload;
  let preloadDone = !preload;
  let writeInvalidated = false;

  function checkpointFromSnapshot(snap) {
    return {
      state: {
        time_ms: snap.time_ms,
        reassessment: snap.reassessment,
        evidence_need: snap.evidence_need,
        stability: snap.stability,
        reassessment_active: snap.reassessment_active,
        evidence_need_active: snap.evidence_need_active,
        stability_active: snap.stability_active,
        circadian_quiet: snap.circadian_quiet,
        rpe_count: snap.rpe_count,
        last_rpe: snap.last_rpe,
      },
      transitions: { reassessment: null, evidence_need: null, stability: null },
      impulses: { reassessment: null, evidence_need: null, stability: null },
    };
  }

  function advanceMemCore(envelopes) {
    try {
      const snap = memCore.snapshot();
      if (snap.task_count + 1 > CONFIG.max_tasks || snap.record_count + envelopes.length > CONFIG.max_events) {
        memCore = createShadow({ checkpoint: memCore.exportCheckpoint() });
      }
      for (const env of envelopes) memCore.ingest(env);
    } catch {}
  }

  function notifyPending(next) {
    const val = Boolean(next);
    if (val === lastNotifiedPending) return;
    lastNotifiedPending = val;
    if (typeof onPendingChange === 'function') {
      try { onPendingChange(val, val && pending?.meta?.origin === 'phone' ? 'phone' : 'pc'); } catch {}
    }
  }

  // every settled turn, verified or not, as numbers and ids only (the observation journal); Tor turns never
  function observe(turn, info) {
    if (typeof onSettle !== 'function' || torCancelledTurns.has(turn) || inTorQuarantine()) return;
    try {
      const meta = turnMeta.get(turn) || {};
      onSettle({
        at: safeTime(now()),
        turnId: typeof meta.turnId === 'string' ? meta.turnId : null,
        origin: meta.origin === 'phone' ? 'phone' : 'pc',
        model: meta.model === '26b' ? '26b' : 'e4b',
        branch: ['private', 'nsfw'].includes(meta.branch) ? meta.branch : 'general',
        escalated: Boolean(meta.escalated),
        ...info,
      });
    } catch {}
  }

  function emitVerdict(meta, value, info) {
    if (typeof onVerdict !== 'function') return;
    try { onVerdict(meta || {}, value, info || { source: 'none' }); } catch {}
  }

  function clearPending({ cancel = true, outcome = 'unverified', source = 'none' } = {}) {
    if (!pending) return;
    const entry = pending;
    pending = null;
    if (outcome === 'pos') counts.verified_pos++;
    else if (outcome === 'neg') counts.verified_neg++;
    else if (outcome === 'unverified') counts.unverified++;
    notifyPending(false);
    if (entry.timer != null) {
      try { clearTimer(entry.timer); } catch {}
    }
    // Stage 6 breaker sees exactly the verdict the core gets (buttons / dictionary); the judge stays shadow
    if (outcome !== 'tor' && outcome !== 'judging') {
      const verdictVal = outcome === 'pos' ? 1 : outcome === 'neg' ? -1 : 0;
      emitVerdict(entry.meta, verdictVal, { source });
    }
    if (outcome === 'tor') torCancelledTurns.add(entry.turn);
    if (cancel) {
      try { entry.turn.cancel(); } catch { counts.observer_errors++; }
    }
  }

  async function ensureJournal() {
    if (journal) return journal;
    if (disabled) return null;
    if (typeof dir !== 'string' || !dir) throw new Error('invalid shadow journal dir');
    await fsp.mkdir(dir, { recursive: true });
    const opened = await openJournal(dir);
    if (!opened || typeof opened.appendBatch !== 'function') throw new Error('invalid shadow journal');
    journal = opened;
    return journal;
  }

  if (preload && typeof dir === 'string' && dir) {
    writeChain = writeChain.then(async () => {
      if (disabled || closed) return;
      let j;
      try {
        j = await ensureJournal();
      } catch {
        disabled = true;
        memReady = false;
        counts.observer_errors++;
        return;
      }
      if (!j) return;
      preloadDone = true;
      // If writes already queued while preload was opening the journal, leave memCore & memReady
      // for the upcoming write rebuild instead of overwriting or marking partial state ready.
      if (pendingWrites > 0) return;
      const cp = typeof j.exportCheckpoint === 'function' ? j.exportCheckpoint() : undefined;
      if (cp) {
        try {
          memCore = createShadow({ checkpoint: cp });
        } catch {
          memReady = false;
          writeInvalidated = true;
          return;
        }
      }
      if (!writeInvalidated) memReady = true;
    });
  }

  function enqueuePublish(batch) {
    if (disabled || closed || pendingWrites >= MAX_PENDING_WRITES) { counts.discarded++; return; }
    const envelopes = batch.map((event) => ({ privacy: 'ordinary', event }));
    pendingWrites++;
    writeChain = writeChain.then(async () => {
      if (disabled) { counts.discarded++; memReady = false; writeInvalidated = true; return; }
      let j;
      try {
        j = await ensureJournal();
      } catch {
        disabled = true; // journal open failed: stay quiet until restart
        memReady = false;
        writeInvalidated = true;
        counts.observer_errors++;
        return;
      }
      if (!j) { counts.discarded++; memReady = false; writeInvalidated = true; return; }
      try {
        const res = await j.appendBatch(envelopes);
        if (res?.status === 'accepted' || res?.status === 'duplicate') {
          counts.published++;
          const hasOtherQueued = pendingWrites > 1;
          if (typeof j.exportCheckpoint === 'function') {
            const cp = j.exportCheckpoint();
            if (cp) {
              try {
                memCore = createShadow({ checkpoint: cp });
                writeInvalidated = false;
              } catch {
                writeInvalidated = true;
                memReady = false;
              }
            }
          } else if (res?.state) {
            try {
              memCore = createShadow({ checkpoint: checkpointFromSnapshot(res.state) });
              writeInvalidated = false;
            } catch {
              writeInvalidated = true;
              memReady = false;
            }
          } else if (!writeInvalidated) {
            advanceMemCore(envelopes);
          }
          memReady = preloadDone && !hasOtherQueued && !writeInvalidated;
        } else {
          counts.discarded++;
          writeInvalidated = true;
          memReady = false;
        }
      } catch {
        counts.observer_errors++;
        writeInvalidated = true;
        memReady = false;
      }
    }).finally(() => { pendingWrites--; });
  }

  function inCooldown() {
    const curNow = Number(now());
    let active = false;
    try { active = Boolean(isTorActive?.()); } catch { active = false; }
    if (active) {
      if (Number.isFinite(curNow)) lastTorAt = curNow;
      return true;
    }
    return lastTorAt !== null && Number.isFinite(curNow) && curNow - lastTorAt < torCooldownMs;
  }

  function chatTaintedNow() {
    try { return Boolean(isChatTainted?.()); } catch { return false; }
  }

  function inTorQuarantine() {
    return inCooldown() || chatTaintedNow();
  }

  function isEligible(route, opts) {
    if (disabled || closed || inTorQuarantine()) return false;
    if (!route || typeof route !== 'object') return false;
    if (opts?.rp === true || opts?.quick === true || opts?.cloudFallback === true || opts?.local === false) return false;
    if (opts?.signal?.aborted) return false;
    let snap;
    try {
      snap = freezeSnapshot(route);
    } catch {
      counts.observer_errors++;
      return false;
    }
    return snap !== null && typeof snap === 'object' && snap.worker === null && !snap.computer;
  }

  function openTurnOnRoot(root, signal, features, meta) {
    const task_id = uuid();
    const source_id = uuid();
    let seq = 0;
    let settled = false;
    const nextEvent = (type, fields) => {
      seq++;
      const at = safeTime(now());
      return {
        type,
        schema_version: CONFIG.schema_version,
        config_version: CONFIG.version,
        event_id: uuid(),
        task_id,
        source_id,
        source_seq: seq,
        task_seq: seq,
        occurred_at_ms: at,
        received_at_ms: at,
        ...fields,
      };
    };

    const initial = buffer.add(root, nextEvent('message', {
      origin: 'user',
      route: 'unknown',
      novelty: 0,
      uncertainty: 0,
      contradiction: bit(features?.contradiction),
      urgency: bit(features?.urgency),
    }));
    if (initial.status !== 'buffered') {
      buffer.cancel(root);
      counts.discarded++;
      return NOOP_TURN;
    }

    let turn;
    const onAbort = () => turn.cancel();
    if (signal && typeof signal.addEventListener === 'function') {
      signal.addEventListener('abort', onAbort, { once: true });
    }
    const cleanup = () => {
      if (signal && typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', onAbort);
      }
      if (pending?.turn === turn) clearPending({ cancel: false });
      activeTurns.delete(turn);
      buffer.cancel(root);
    };

    turn = Object.freeze({
      complete(verifiedOpts) {
        if (settled) return;
        settled = true;
        try {
          const isVerified = verifiedOpts?.verified === true;
          const utility = isVerified && Object.hasOwn(verifiedOpts, 'utility') ? verifiedOpts.utility : 1;
          const terminal = isVerified
            ? {
                // a verified negative verdict ("не то") is a measured failure, not a completed task
                outcome: utility < 0 ? 'failed' : 'completed',
                validation: 'verified',
                utility,
              }
            : { outcome: 'completed', validation: 'unverified' };
          buffer.add(root, nextEvent('task_completed', terminal));
          const res = buffer.finish(root);
          if (res.status === 'published') enqueuePublish(res.batch);
          else counts.discarded++;
          observe(turn, {
            outcome: terminal.outcome,
            validation: terminal.validation,
            verdict: isVerified ? utility : null,
            verdict_source: isVerified && ['dict', 'button', 'judge'].includes(verifiedOpts?.source) ? verifiedOpts.source : 'none',
            published: res.status === 'published',
          });
        } catch {
          counts.observer_errors++;
        } finally {
          cleanup();
        }
      },
      fail(err) {
        if (settled) return;
        if (isAbort(err, signal)) { turn.cancel(); return; }
        settled = true;
        try {
          buffer.add(root, nextEvent('error', { error_kind: classifyError(err) }));
          // Failures remain unverified until a dedicated verifier adapter exists (BRAIN_V1: no penalty on unavailable/timeout).
          buffer.add(root, nextEvent('task_completed', {
            outcome: 'failed',
            validation: 'unverified',
          }));
          const res = buffer.finish(root);
          if (res.status === 'published') enqueuePublish(res.batch);
          else counts.discarded++;
          observe(turn, { outcome: 'failed', validation: 'unverified', verdict: null, verdict_source: 'none', published: false, error_kind: classifyError(err) });
        } catch {
          counts.observer_errors++;
        } finally {
          cleanup();
        }
      },
      cancel() {
        if (settled) return;
        settled = true;
        try {
          counts.discarded++;
          observe(turn, {
            outcome: heldTurns.has(turn) ? 'completed' : 'cancelled',
            validation: 'unverified',
            verdict: null,
            verdict_source: 'none',
            published: false,
          });
        } catch {
          counts.observer_errors++;
        } finally {
          cleanup();
        }
      },
      wasTorCancelled: () => torCancelledTurns.has(turn),
      // Tor showed up after the turn opened (notes, tools): drop it without a trace
      torCancel() {
        torCancelledTurns.add(turn);
        turn.cancel();
      },
    });
    activeTurns.add(turn);
    if (meta && typeof meta === 'object') turnMeta.set(turn, { ...meta });
    return turn;
  }

  function start(route, opts) {
    if (!isEligible(route, opts)) return NOOP_TURN;
    let root = null;
    try {
      root = buffer.open('ordinary');
      return openTurnOnRoot(root, opts?.signal, opts?.features, opts?.meta);
    } catch {
      counts.observer_errors++;
      if (root) buffer.cancel(root);
      return NOOP_TURN;
    }
  }

  function hold(turn, extraMeta) {
    try {
      if (!turn || !activeTurns.has(turn)) return;
      if (disabled || closed) { turn.cancel(); return; }
      if (inTorQuarantine()) { torCancelledTurns.add(turn); turn.cancel(); return; }
      clearPending({ cancel: true, outcome: 'unverified' });
      const heldAt = Number(now());
      const prevMeta = turnMeta.get(turn) || {};
      const mergedMeta = extraMeta && typeof extraMeta === 'object' ? { ...prevMeta, ...extraMeta } : prevMeta;
      turnMeta.set(turn, mergedMeta);
      const entry = { turn, meta: mergedMeta, timer: null, heldAt };
      heldTurns.add(turn);
      pending = entry;
      entry.timer = setTimer(() => {
        if (pending !== entry) return;
        clearPending({ cancel: true, outcome: 'unverified' });
      }, pendingTtlMs);
      entry.timer?.unref?.();
      notifyPending(true);
    } catch {
      counts.observer_errors++;
      try { turn?.cancel?.(); } catch {}
    }
  }

  // keepDeferred: a turn not observed (cloud, quick, harness) still lets the judge finish the previous one
  function dropPending({ outcome = 'unverified', keepDeferred = false } = {}) {
    try {
      if (keepDeferred && outcome !== 'tor') {
        clearPending({ cancel: true, outcome });
        return;
      }
      if (outcome === 'tor' && deferredJudge?.entry) torCancelledTurns.add(deferredJudge.entry.turn);
      dropDeferred();
      judgeEpoch++;
      try { verdictJudge?.abortAll?.(); } catch {}
      clearPending({ cancel: true, outcome });
    } catch {}
  }

  // a 👍/👎 press; with turnId it counts only for that held turn (a late phone tap never hits a newer one)
  function verdict(v, { turnId, origin } = {}) {
    try {
      if (v !== 1 && v !== -1) return false;
      if (disabled || closed || !pending) return false;
      if (turnId !== undefined && pending.meta?.turnId !== turnId) return false;
      if (origin !== undefined && (pending.meta?.origin === 'phone' ? 'phone' : 'pc') !== origin) return false;
      if (inTorQuarantine()) {
        dropPending({ outcome: 'tor' });
        return false;
      }
      const entry = pending;
      const curNow = Number(now());
      const expired = Number.isFinite(entry.heldAt) && Number.isFinite(curNow) && curNow - entry.heldAt >= pendingTtlMs;
      if (expired) {
        clearPending({ cancel: true, outcome: 'unverified' });
        return false;
      }
      clearPending({ cancel: false, outcome: v === 1 ? 'pos' : 'neg', source: 'button' });
      entry.turn.complete({ verified: true, utility: v, source: 'button' });
      return true;
    } catch {
      counts.observer_errors++;
      clearPending({ cancel: true, outcome: 'unverified' });
      return false;
    }
  }

  // forget the deferred judge item; a turn it held is cancelled, never left open
  function dropDeferred() {
    const held = deferredJudge?.entry;
    deferredJudge = null;
    abandonHeld(held);
  }

  // a turn waiting for the judge that will never get a verdict: counted as unverified, or dropped as Tor
  function abandonHeld(held) {
    if (!held || !activeTurns.has(held.turn)) return;
    try {
      if (inTorQuarantine()) torCancelledTurns.add(held.turn);
      else {
        counts.unverified++;
        emitVerdict(held.meta, 0, { source: 'judge' });
      }
      held.turn.cancel();
    } catch {
      counts.observer_errors++;
    }
  }

  // A turn held for the active judge: PLUS/MINUS make it verified, anything else leaves it unverified.
  function settleJudged(entry, verdict) {
    if (!entry || !activeTurns.has(entry.turn)) return; // stopped meanwhile: already settled as cancelled
    try {
      if (verdict === 'PLUS' || verdict === 'MINUS') {
        const v = verdict === 'PLUS' ? 1 : -1;
        if (v === 1) counts.verified_pos++;
        else counts.verified_neg++;
        emitVerdict(entry.meta, v, { source: 'judge' });
        entry.turn.complete({ verified: true, utility: v, source: 'judge' });
      } else {
        counts.unverified++;
        emitVerdict(entry.meta, 0, { source: 'judge' });
        entry.turn.cancel();
      }
    } catch {
      counts.observer_errors++;
      try { entry.turn.cancel(); } catch {}
    }
  }

  // One judge call, capped so a stuck model never holds the chain; null on timeout.
  async function runOneJudge(item) {
    const baseCapMs = Number.isFinite(judgeChainTimeoutMs) && judgeChainTimeoutMs > 0
      ? judgeChainTimeoutMs
      : (Number.isFinite(verdictJudge.maxTimeoutMs) && verdictJudge.maxTimeoutMs > 0 ? verdictJudge.maxTimeoutMs : 6000) + 1000;
    let timer = null;
    try {
      const pendingJudge = Promise.resolve().then(() => verdictJudge.judge(item.text, { dictVerdict: item.dictVerdict }));
      return await Promise.race([
        pendingJudge,
        new Promise((resolve) => {
          timer = setTimer(() => {
            try { verdictJudge.abortAll?.(); } catch {}
            resolve(null);
          }, baseCapMs);
          timer?.unref?.();
        }),
      ]);
    } finally {
      if (timer != null) {
        try { clearTimer(timer); } catch {}
      }
    }
  }

  function enqueueJudge(item) {
    const held = item?.entry || null;
    if (!verdictJudge || disabled || closed || !item || inTorQuarantine()) {
      abandonHeld(held);
      return;
    }
    const epoch = judgeEpoch;
    const stale = () => disabled || closed || epoch !== judgeEpoch || inTorQuarantine();
    judgeChain = judgeChain.then(async () => {
      if (stale()) {
        abandonHeld(held);
        return null;
      }
      const res = await runOneJudge(item);
      if (held) {
        if (stale()) abandonHeld(held);
        else settleJudged(held, res?.status === 'ok' ? res.verdict : null);
      }
      return res;
    }).catch(() => {
      abandonHeld(held);
      return null;
    });
  }

  function runDeferredJudge() {
    if (!deferredJudge || disabled || closed) return;
    const item = deferredJudge;
    deferredJudge = null;
    enqueueJudge(item); // a Tor quarantine cancels a held turn there
  }

  function resolvePending(messages, opts) {
    if (!pending) return;
    const entry = pending;
    try {
      const curNow = Number(now());
      const expired = Number.isFinite(entry.heldAt) && Number.isFinite(curNow) && curNow - entry.heldAt >= pendingTtlMs;
      if (disabled || closed || expired || opts?.rp === true) {
        dropDeferred();
        clearPending({ cancel: true, outcome: 'unverified' });
        return;
      }
      // a message from the other place (PC vs phone) is not a reaction to this answer: leave it waiting
      if ((entry.meta?.origin === 'phone' ? 'phone' : 'pc') !== (opts?.origin === 'phone' ? 'phone' : 'pc')) return;
      const torPreds = opts?.tor;
      if (inTorQuarantine() || !torPreds || typeof torPreds.wantsTor !== 'function'
          || typeof torPreds.onionLink !== 'function' || contextMentionsTor(messages, torPreds)) {
        dropPending({ outcome: 'tor' });
        return;
      }
      const said = opts?.said;
      const v = verdictOf(said);
      const text = typeof said === 'string' ? said : '';
      // 'active': no dictionary verdict, so the E4B judge decides; the turn stays open until it answers
      const judgeDecides = v !== 1 && v !== -1 && opts?.judge === 'active' && verdictJudge && isJudgeableText(text);
      if (v === 1 || v === -1) {
        clearPending({ cancel: false, outcome: v === 1 ? 'pos' : 'neg', source: 'dict' });
        entry.turn.complete({ verified: true, utility: v, source: 'dict' });
      } else if (judgeDecides) {
        clearPending({ cancel: false, outcome: 'judging' });
        const item = { text, dictVerdict: null, entry };
        if (opts?.deferJudge === true) {
          dropDeferred();
          deferredJudge = item;
        } else enqueueJudge(item);
        return;
      } else {
        clearPending({ cancel: false, outcome: 'unverified' });
        entry.turn.cancel();
      }
      if (verdictJudge && (opts?.judge === 'shadow' || opts?.judge === 'active')) {
        const item = { text, dictVerdict: v };
        if (opts?.deferJudge === true) {
          dropDeferred();
          deferredJudge = item;
        }
        else enqueueJudge(item);
      }
    } catch {
      counts.observer_errors++;
      clearPending({ cancel: true, outcome: 'unverified' });
    }
  }

  async function withTurn(route, opts, fn) {
    const callback = typeof opts === 'function' && fn === undefined ? opts : fn;
    const options = typeof opts === 'function' && fn === undefined ? undefined : opts;
    if (!isEligible(route, options)) return callback(NOOP_TURN);
    return buffer.withTask('ordinary', async (root) => {
      let turn = NOOP_TURN;
      try {
        turn = openTurnOnRoot(root, options?.signal, options?.features);
      } catch {
        counts.observer_errors++;
        buffer.cancel(root);
      }
      try {
        const out = await callback(turn);
        if (options?.signal?.aborted) turn.cancel();
        else turn.complete();
        return out;
      } catch (err) {
        turn.fail(err);
        throw err;
      } finally {
        turn.cancel();
      }
    });
  }

  async function flush() {
    runDeferredJudge();
    try { await writeChain; } catch {}
    try { await judgeChain; } catch {}
  }

  function close() {
    if (closing) return closing;
    try { verdictJudge?.abortAll?.(); } catch {}
    runDeferredJudge();
    closed = true;
    closing = (async () => {
      clearPending({ cancel: true });
      for (const turn of [...activeTurns]) turn.cancel();
      await flush();
      if (journal) {
        const j = journal;
        journal = null;
        try { await j.close(); } catch { counts.observer_errors++; }
      }
    })();
    return closing;
  }

  // Any Tor activity anywhere in Capri (renderer Tor search, agent tor/dark node, the Tor window):
  // drop the waiting verdict and every turn in flight. Nothing is counted or recorded about it.
  function torTouched() {
    try {
      const curNow = Number(now());
      if (Number.isFinite(curNow)) lastTorAt = curNow;
      dropPending({ outcome: 'tor' });
      for (const turn of [...activeTurns]) {
        torCancelledTurns.add(turn);
        turn.cancel();
      }
    } catch {}
  }

  // Read-only projection of core channels at `nowMs` plus current turn features (zero disk I/O, no state mutation).
  function peekChannels(nowMs, features = {}) {
    if (disabled || closed || !memReady || inTorQuarantine() || features?.tor === true) return null;
    try {
      const at = safeTime(nowMs === undefined || nowMs === null ? now() : nowMs);
      const baseSnap = memCore.snapshot();
      const probe = createShadow({ checkpoint: memCore.exportCheckpoint() });
      const res = probe.ingest({
        privacy: 'ordinary',
        event: {
          type: 'message',
          schema_version: CONFIG.schema_version,
          config_version: CONFIG.version,
          event_id: PEEK_IDS.event_id,
          task_id: PEEK_IDS.task_id,
          source_id: PEEK_IDS.source_id,
          source_seq: 1,
          task_seq: 1,
          occurred_at_ms: at,
          received_at_ms: at,
          origin: 'user',
          route: 'unknown',
          novelty: 0,
          uncertainty: 0,
          contradiction: bit(features?.contradiction),
          urgency: bit(features?.urgency),
        },
      });
      if (res?.status !== 'accepted' || !res.state) return null;
      return Object.freeze({
        ...res.state,
        record_count: baseSnap.record_count,
        event_count: baseSnap.event_count,
        task_count: baseSnap.task_count,
      });
    } catch {
      return null;
    }
  }

  return Object.freeze({
    start,
    hold,
    resolvePending,
    runDeferredJudge,
    verdict,
    dropPending,
    torTouched,
    isTorBlocked: inTorQuarantine,
    pendingTurnId: () => (pending ? pending.meta?.turnId || null : null),
    peekChannels,
    withTurn,
    stats: () => ({
      ...counts,
      completed_turns: counts.verified_pos + counts.verified_neg + counts.unverified + (pending ? 1 : 0),
      ...(verdictJudge ? verdictJudge.stats() : {}),
    }),
    flush,
    close,
  });
}

module.exports = { contextMentionsTor, MAX_PENDING_WRITES, TOR_COOLDOWN_MS, createShadowHook, classifyError };
