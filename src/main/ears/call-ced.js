'use strict';

const P = require('./pipeline');

const WINDOW_SAMPLES = 5 * P.SR;
const MAX_WINDOWS = 2;
const MIN_SAMPLES = P.SR / 2;
const MAX_TAGS = 128;
const MAX_EVENTS = 3;

// Only calibrated, ordinary, named acoustic events from the speech phrase.
// In particular, raw AudioSet text, generic speech/room tags, and inferred
// danger alerts are not part of the call contract.
const CALL_EVENTS = new Set([
  'laughter', 'snicker', 'giggle', 'chuckle, chortle', 'belly laugh', 'baby laughter',
  'cough', 'throat clearing', 'sneeze', 'sniff', 'crying, sobbing', 'baby cry, infant cry',
  'whimper', 'whispering', 'shout', 'yell', 'sigh', 'gasp', 'breathing',
  'music', 'clapping', 'applause', 'dog', 'bark', 'cat', 'meow',
  'knock', 'door', 'doorbell', 'ding-dong', 'typing', 'computer keyboard', 'mouse click',
  'walk, footsteps', 'footsteps', 'rain', 'wind',
]);

const empty = (status) => ({ status, events: [] });

/**
 * CED metadata from an already captured, VAD-approved mono Float32 phrase.
 * Does not capture, resample, persist, identify a speaker, or transcribe.
 * tagger(window, sampleRate) must synchronously return [{ name, prob }].
 */
function analyzeCallCed(samples, { sampleRate = P.SR, tagger } = {}) {
  if (!(samples instanceof Float32Array) || sampleRate !== P.SR) return empty('invalid_audio');
  if (samples.length < MIN_SAMPLES) return empty('insufficient_audio');
  if (typeof tagger !== 'function') return empty('unavailable');

  const end = Math.min(samples.length, MAX_WINDOWS * WINDOW_SAMPLES);
  const windows = [];
  for (let start = 0; start + MIN_SAMPLES <= end; start += WINDOW_SAMPLES) {
    const stop = Math.min(start + WINDOW_SAMPLES, end);
    const window = samples.subarray(start, stop);
    const level = P.rms(window);
    if (!Number.isFinite(level)) return empty('invalid_audio');
    if (level < P.QUIET_RMS) continue;
    try {
      const raw = tagger(window, P.SR);
      if (!Array.isArray(raw)) {
        if (raw instanceof Promise) raw.catch(() => {});
        return empty('unavailable');
      }
      const safe = [];
      for (let i = 0; i < Math.min(raw.length, MAX_TAGS); i++) {
        const tag = raw[i];
        if (!tag || typeof tag.name !== 'string' || tag.name.length > 64 ||
            !Number.isFinite(tag.prob) || tag.prob < 0 || tag.prob > 1) continue;
        const name = tag.name.trim().toLowerCase();
        if (CALL_EVENTS.has(name) && Object.hasOwn(P.EVENT_RU, name)) {
          safe.push({ name, prob: tag.prob });
        }
      }
      windows.push({ start: start / P.SR, end: stop / P.SR, events: P.keepEvents(safe) });
    } catch {
      return empty('unavailable');
    }
  }
  if (!windows.length) return empty('insufficient_audio');

  const byLabel = new Map();
  for (const { label, score } of P.mergeEvents(windows)) {
    if (!byLabel.has(label) || byLabel.get(label) < score) byLabel.set(label, score);
  }
  const events = [...byLabel].sort((a, b) => b[1] - a[1]).slice(0, MAX_EVENTS)
    .map(([label, confidence]) => ({ label, confidence }));
  return { status: 'ok', events };
}

module.exports = { analyzeCallCed };

