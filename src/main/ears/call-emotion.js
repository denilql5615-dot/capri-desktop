'use strict';

const LABELS = new Set(['angry', 'sad', 'happy']);
const STATUS = new Set(['warming', 'too_short', 'too_long', 'uncertain', 'busy', 'timeout', 'unavailable', 'no_speech']);

/** Reports a model guess only. Neither a neutral fallback nor an input to agent behavior. */
function normalizeCallEmotion(result) {
  if (!result || typeof result !== 'object') return { status: 'unavailable' };
  const status = result.status;
  if (status === 'estimated' && LABELS.has(result.label) &&
      typeof result.score === 'number' && Number.isFinite(result.score) && result.score >= 0.6 && result.score <= 1) {
    return { status, label: result.label, score: +result.score.toFixed(2) };
  }
  return { status: STATUS.has(status) ? status : 'uncertain' };
}

/** Run at most one optional analysis outside the ASR queue, with a firm response budget. */
function createCallEmotionObserver({ isCalibrated, isReady, warm, infer, maxWaitMs = 450 }) {
  let pending = null;
  return async (samples, { hasSpeech = false } = {}) => {
    if (!hasSpeech) return { status: 'no_speech' };
    if (!samples || samples.length < 16000) return { status: 'too_short' };
    if (samples.length > 128000) return { status: 'too_long' };
    let timer;
    try {
      if (!isCalibrated()) return { status: 'unavailable' };
      warm();
      if (!isReady()) return { status: 'warming' };
      if (pending) return { status: 'busy' };
      pending = Promise.resolve().then(() => infer(samples)).then((raw) => {
        if (!raw) return { status: 'unavailable' };
        if (raw.clear !== true) return { status: 'uncertain' };
        return normalizeCallEmotion({ status: 'estimated', label: raw.key, score: raw.score });
      }, () => ({ status: 'unavailable' })).finally(() => { pending = null; });
      const timeout = new Promise((resolve) => {
        timer = setTimeout(() => resolve({ status: 'timeout' }), maxWaitMs);
      });
      return await Promise.race([pending, timeout]);
    } catch {
      return { status: 'unavailable' };
    } finally { if (timer !== undefined) clearTimeout(timer); }
  };
}

module.exports = { createCallEmotionObserver, normalizeCallEmotion };
