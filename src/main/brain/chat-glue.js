'use strict';

// Glue between Capri's main chat:send IPC handler and the passive shadow brain observer.
// Kept separate from Electron IPC so chat lifecycle transitions can be tested directly.

function defaultYourWords(messages) {
  if (!Array.isArray(messages)) return '';
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m && m.role === 'user') {
      return typeof m.content === 'string' ? m.content.split('\n\n(Note for you')[0] : '';
    }
  }
  return '';
}

function isAbortLike(err, signal) {
  return Boolean(signal?.aborted || err?.message === 'stopped' || err?.name === 'AbortError' || err?.code === 'ABORT_ERR');
}

/** Stage 5-min barrier: only plain local chat without desktop control is ordinary; workers are unknown. */
function routeClass(route) {
  return route && typeof route === 'object' && route.worker === null && !route.computer ? 'ordinary' : 'unknown';
}

function createChatGlue({
  getHook,
  tor,
  salience,
  contextMentionsTor,
  isLocalModel,
  isTorBlocked,
  isChatTainted,
  onRefuse, // (reason) => void: why startLocal gave no turn (dev log)
  yourWords = defaultYourWords,
} = {}) {
  const getSalience = () => (typeof salience === 'function' ? salience : require('./amygdala').salience);
  const getTorScreen = () => (typeof contextMentionsTor === 'function' ? contextMentionsTor : require('./shadow-hook').contextMentionsTor);

  // origin 'pc' | 'phone': a message resolves only a turn held from the same place
  function beforeTurn(messages, cfg, { origin = 'pc' } = {}) {
    if (cfg?.brainShadow !== true || typeof getHook !== 'function') return;
    try {
      const hook = getHook(false);
      if (!hook) return;
      if (typeof isTorBlocked === 'function' && isTorBlocked()) {
        hook.torTouched?.();
        return;
      }
      if ((typeof isChatTainted === 'function' && isChatTainted()) || hook.isTorBlocked?.()) {
        hook.dropPending?.({ outcome: 'tor' });
        return;
      }
      hook.resolvePending(messages, {
        origin,
        get said() { return yourWords(messages); },
        tor,
        rp: cfg.rp === true,
        judge: ['shadow', 'active'].includes(cfg.brainVerdictJudge) ? cfg.brainVerdictJudge : 'off',
        deferJudge: true,
      });
    } catch {}
  }

  function startLocal(route, messages, cfg, signal, opts) {
    const refuse = (reason) => {
      try { onRefuse?.(reason); } catch {}
      return null;
    };
    if (cfg?.brainShadow !== true || typeof getHook !== 'function') return refuse('off');
    try {
      if (cfg.rp === true || signal?.aborted) return refuse(cfg.rp === true ? 'rp' : 'aborted');
      if (routeClass(route) !== 'ordinary') return refuse('route');
      if (typeof isTorBlocked === 'function' && isTorBlocked()) return refuse('tor cooldown');
      if (typeof isChatTainted === 'function' && isChatTainted()) return refuse('chat tainted by tor');
      if (getHook(false)?.isTorBlocked?.()) return refuse('hook tor quarantine');
      if (typeof isLocalModel === 'function' && !isLocalModel(cfg)) return refuse('not a local model');
      if (!tor || typeof tor.wantsTor !== 'function' || typeof tor.onionLink !== 'function') return refuse('no tor predicates');
      if (getTorScreen()(messages, tor)) return refuse('tor words in context');
      const hook = getHook(true);
      if (!hook) return refuse('no hook');
      const features = getSalience()(yourWords(messages));
      return hook.start(route, {
        signal,
        local: true,
        rp: cfg.rp === true,
        features,
        ...(opts?.meta && { meta: opts.meta }),
      });
    } catch (err) {
      return refuse(`error: ${err?.message || err}`);
    }
  }

  function afterSuccess(turn, extraMeta) {
    if (!turn || typeof getHook !== 'function') return;
    try {
      getHook(false)?.hold(turn, extraMeta);
    } catch {}
  }

  function afterError(turn, err, signal) {
    if (!turn) return;
    try {
      if (isAbortLike(err, signal)) turn.cancel?.();
      else turn.fail?.(err);
    } catch {}
  }

  function onModelSwitch(turn) {
    if (!turn) return;
    try {
      turn.cancel?.();
    } catch {}
  }

  function afterTurn(cfg) {
    if ((cfg && cfg.brainShadow !== true) || typeof getHook !== 'function') return;
    try {
      getHook(false)?.runDeferredJudge?.();
    } catch {}
  }

  function dropPending(opts) {
    if (typeof getHook !== 'function') return;
    try {
      getHook(false)?.dropPending?.(opts);
    } catch {}
  }

  function onNonLocalTurn(_route, opts) {
    dropPending({ ...opts, keepDeferred: true });
    return null;
  }

  return Object.freeze({
    beforeTurn,
    startLocal,
    afterSuccess,
    afterError,
    onModelSwitch,
    afterTurn,
    dropPending,
    onNonLocalTurn,
  });
}

module.exports = { createChatGlue, routeClass };
