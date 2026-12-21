'use strict';

const { normalizeCallEmotion } = require('./call-emotion');
const NAMES = new Set(['emotion', 'ced', 'cam']);
const CED_STATUS = new Set(['ok', 'unavailable', 'insufficient_audio', 'invalid_audio']);
const SCOPE = /^call-[a-f0-9]{8}-[a-f0-9]{3}$/;

function callEarNames(raw) {
  const values = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(',') : [];
  return [...new Set(values.map((x) => typeof x === 'string' ? x.trim().toLowerCase() : '').filter((x) => NAMES.has(x)))];
}

function safeCallExtras(names, raw) {
  const out = {};
  const data = raw && typeof raw === 'object' ? raw : {};
  if (names.includes('emotion')) out.emotion = normalizeCallEmotion(data.emotion);
  if (names.includes('ced')) {
    const status = CED_STATUS.has(data.ced?.status) ? data.ced.status : 'unavailable';
    const events = status === 'ok' && Array.isArray(data.ced.events)
      ? data.ced.events.filter((e) => e && typeof e.label === 'string' &&
          /^[\p{L}\d +/,_-]{1,60}$/u.test(e.label) && typeof e.confidence === 'number' &&
          Number.isFinite(e.confidence) && e.confidence >= 0 && e.confidence <= 1)
        .slice(0, 3).map((e) => ({ label: e.label, confidence: +e.confidence.toFixed(2) }))
      : [];
    out.ced = { status, events };
  }
  if (names.includes('cam')) {
    const label = typeof data.cam?.speaker === 'string' && /^speaker-[1-8]$/.test(data.cam.speaker) ? data.cam.speaker : null;
    out.cam = label ? { status: 'ok', speaker: label } : { status: 'unknown' };
  }
  return out;
}

function isCallEarScope(scope) { return typeof scope === 'string' && SCOPE.test(scope); }

module.exports = { callEarNames, safeCallExtras, isCallEarScope };
