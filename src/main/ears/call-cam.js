// Optional call diagnostics only. A speaker label is a per-call cluster,
// not an identification, enrollment, or transcription result.
'use strict';

const SR = 16000;
const MIN_SAMPLES = SR;
const MIN_NEW_SAMPLES = Math.floor(1.5 * SR);
const MAX_SAMPLES = 5 * SR;
const MIN_RMS = 0.005;
const MATCH = 0.70;
const SEPARATE = 0.30;
const GAP = 0.10;
const MAX_EMBEDDING = 1024;
const MAX_SPEAKERS = 4;
const LIMIT = 16;
const TTL_MS = 5 * 60 * 1000;

function isCallCamId(id) {
  // CallEngine constructs call- + the first 12 chars of crypto.randomUUID().
  return typeof id === 'string' && id.length === 17 && /^call-[0-9a-f]{8}-[0-9a-f]{3}$/.test(id);
}

function callCamClip(samples) {
  // Caller must supply one VAD-confirmed speech segment already at 16 kHz.
  if (!(samples instanceof Float32Array) || samples.length < MIN_SAMPLES) return null;
  const clip = samples.subarray(0, MAX_SAMPLES);
  let sum = 0;
  let squareSum = 0;
  for (const x of clip) {
    if (!Number.isFinite(x) || Math.abs(x) > 1) return null;
    sum += x;
    squareSum += x * x;
  }
  // Remove DC offset so constant/malformed input isn't accepted as speech.
  const mean = sum / clip.length;
  return squareSum / clip.length - mean * mean >= MIN_RMS ** 2 ? clip : null;
}

function unitVector(value) {
  if ((!Array.isArray(value) && !(value instanceof Float32Array)) ||
      value.length < 2 || value.length > MAX_EMBEDDING) return null;
  const copy = new Float32Array(value.length);
  let squared = 0;
  for (let i = 0; i < value.length; i++) {
    const n = value[i];
    if (typeof n !== 'number' || !Number.isFinite(n)) return null;
    copy[i] = n;
    if (!Number.isFinite(copy[i])) return null;
    squared += copy[i] * copy[i];
  }
  if (squared <= 0 || !Number.isFinite(squared)) return null;
  const mag = Math.sqrt(squared);
  for (let i = 0; i < copy.length; i++) copy[i] /= mag;
  return copy;
}

function dot(a, b) {
  let similarity = 0;
  for (let i = 0; i < a.length; i++) similarity += a[i] * b[i];
  return similarity;
}

function createCallCam({ voiceprint, now = Date.now, ttlMs = TTL_MS, maxCalls = LIMIT } = {}) {
  if (typeof voiceprint !== 'function' || typeof now !== 'function') throw new TypeError('Expected CAM++ voiceprint and clock functions');
  if (!Number.isInteger(ttlMs) || ttlMs < 1 || ttlMs > TTL_MS ||
      !Number.isInteger(maxCalls) || maxCalls < 1 || maxCalls > LIMIT) throw new RangeError('Invalid CAM++ call limits');

  const calls = new Map();

  function release(id) {
    const state = calls.get(id);
    if (!state) return;
    clearTimeout(state.timer);
    for (const ref of state.refs) ref.fill(0);
    calls.delete(id);
  }

  function clear() {
    for (const id of calls.keys()) release(id);
  }

  function remember(id, state, time) {
    clearTimeout(state.timer);
    state.last = time;
    calls.delete(id);
    calls.set(id, state);
    state.timer = setTimeout(() => {
      if (calls.get(id) === state) release(id);
    }, ttlMs);
    state.timer.unref?.();
  }

  function label(id, samples) {
    if (!isCallCamId(id)) return null;
    const time = now();
    for (const [key, state] of calls) {
      if (time - state.last >= ttlMs) release(key);
    }
    const clip = callCamClip(samples);
    if (!clip) return null;
    let vector;
    try {
      vector = unitVector(voiceprint(clip));
    } catch {
      return null;
    }
    if (!vector) return null;

    let state = calls.get(id);
    let retained = false;
    try {
      if (!state && clip.length < MIN_NEW_SAMPLES) return null;
      if (state && state.refs[0].length !== vector.length) return null;

      let best = -Infinity;
      let next = -Infinity;
      let nearest = -1;
      if (state) {
        for (let i = 0; i < state.refs.length; i++) {
          const similarity = dot(vector, state.refs[i]);
          if (similarity > best) {
            next = best;
            best = similarity;
            nearest = i;
          } else if (similarity > next) {
            next = similarity;
          }
        }
        if (best >= MATCH && best - next >= GAP) {
          remember(id, state, time);
          return 'speaker-' + (nearest + 1);
        }
        // Similarity between the thresholds, too many clusters, or too little
        // signal for a new cluster is unknown rather than a guessed label.
        if (best > SEPARATE || state.refs.length >= MAX_SPEAKERS || clip.length < MIN_NEW_SAMPLES) return null;
      } else {
        if (calls.size >= maxCalls) release(calls.keys().next().value);
        state = { refs: [], timer: null, last: time };
      }
      state.refs.push(vector);
      retained = true;
      remember(id, state, time);
      return 'speaker-' + state.refs.length;
    } finally {
      if (!retained) vector.fill(0);
    }
  }

  return { label, release, clear };
}

module.exports = { createCallCam, isCallCamId, callCamClip };
