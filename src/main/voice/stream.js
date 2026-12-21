'use strict';

// Streaming sentence-by-sentence TTS pipeline for Live Call mode:
// - Splits streamed model deltas into natural spoken sentences without breaking decimals/abbreviations or code blocks.
// - Synthesizes sentence 1 immediately on Radeon 780M (TTFA ~2-3s instead of waiting 12-14s for the full reply).
// - Supports instant AbortController cancellation for barge-in.
// - Provides cached 1 ms verbal fillers ("Секундочку...", "Сейчас проверю.") triggered ONLY for tools or >3s thinking.

const herVoice = require('./index');
const presets = require('./presets');
const { forSpeech: speakable } = require('./normalize');

const FILLER_DELAY_MS = 3000;
const MAX_SPOKEN_CHARS = 1800;
const QWENTTS_SPLIT = Object.freeze({ minFirstChars: 40, firstMaxChars: 160, minChars: 220, maxChars: 420 });
// A continuous stream (Opus/PCM to the phone) has no joints, so her voice may start at the first comma or sentence
// end after 20 characters instead of 40 (21.12: Danyal traded a little of the first phrase's intonation for it).
// MP3 pieces keep the old split: there an extra cut is an extra joint.
const STREAM_FIRST_CLAUSE_CHARS = 20;
// After that first phrase a stream needs no cuts at all: every new synthesis request costs the engine a restart
// (0.3–1 s) with nothing to play, and the phone heard it as breaks at sentence ends (21.12). So the rest of the
// reply goes in as few, long requests as the engine takes.
const STREAM_REST = Object.freeze({ minChars: 600, maxChars: 900 });

// Common abbreviations where a trailing dot must NOT end a spoken sentence.
const ABBREV_RE = /(?:^|[\s(])(?:т\.(?:д|е|п|к|н|ч)|и т\.д|и т\.п|г|гг|см|стр|рис|гл|ул|д|кв|мин|сек|руб|тыс|млн|млрд|им|др|пр|проф|e\.g|i\.e|vs|etc|mr|mrs|ms|dr|st)\.$/i;

const fillerMp3Cache = new Map();

/**
 * Incremental sentence splitter for streamed Russian/English LLM tokens.
 * Keeps normal spoken replies (<= 360 chars) as ONE continuous smooth TTS clip (zero choppy pauses or
 * repeated ICL reference encoding overhead), splitting only genuinely long explanations at sentence ends.
 */
function createSentenceSplitter({ minFirstChars = 360, firstClauseChars = 0, firstMaxChars = 420, minChars = 220, maxChars = 420 } = {}) {
  let buf = '';
  let emitted = 0;
  let inFence = false;
  let totalAccepted = 0;

  function stripFencesIncremental(raw) {
    let out = '';
    let idx = 0;
    while (idx < raw.length) {
      const fenceAt = raw.indexOf('```', idx);
      if (fenceAt === -1) {
        if (!inFence) out += raw.slice(idx);
        break;
      }
      if (!inFence) {
        out += raw.slice(idx, fenceAt);
        inFence = true;
      } else {
        inFence = false;
      }
      idx = fenceAt + 3;
    }
    return out;
  }

  function findSplitIndex(text, minLen, softMax) {
    for (let i = minLen - 1; i < text.length; i++) {
      const ch = text[i];
      // Paragraph break
      if (ch === '\n' && text[i + 1] === '\n') {
        return i + 2;
      }
      if (ch === '.' || ch === '!' || ch === '?' || ch === '…') {
        // Consume consecutive punctuation like "?!", "..."
        let end = i + 1;
        while (end < text.length && (text[end] === '.' || text[end] === '!' || text[end] === '?' || text[end] === '…' || text[end] === '»' || text[end] === '"' || text[end] === ')')) {
          end++;
        }
        const next = text[end];
        // Don't split inside numbers/IPs/URLs (3.14, .107, a.b) — require whitespace/newline after dot
        if (ch === '.' && next && !/[\s\r\n]/.test(next)) continue;
        // Don't split right after a digit+dot if followed by digit ("1.2")
        if (ch === '.' && i > 0 && /\d/.test(text[i - 1]) && next && /\d/.test(next)) continue;
        // Don't split right at the end of buffer without seeing the following whitespace (might be decimal/abbrev)
        if (ch === '.' && end === text.length) continue;
        const candidate = text.slice(0, end).trim();
        if (candidate.length < minLen) continue;
        if (ch === '.' && ABBREV_RE.test(candidate)) continue;
        return end;
      }
    }
    // Soft split if the first chunk or a run-on sentence grows long (keeps TTFA low)
    if (text.length >= softMax) {
      for (let i = softMax; i >= Math.floor(softMax * 0.45); i--) {
        if ((text[i] === ',' || text[i] === ';' || text[i] === '—' || text[i] === ':') && text[i + 1] === ' ') {
          return i + 1;
        }
      }
      const sp = text.lastIndexOf(' ', softMax);
      if (sp >= minLen) return sp + 1;
    }
    return -1;
  }

  /** The first clause break (", ", "; ", ": ", " — ") at or after `minLen` characters, or -1. */
  function findClauseIndex(text, minLen) {
    for (let i = minLen - 1; i + 1 < text.length; i++) {
      const ch = text[i];
      if ((ch === ',' || ch === ';' || ch === ':' || ch === '—') && text[i + 1] === ' ') return i + 1;
    }
    return -1;
  }

  function drain() {
    const ready = [];
    while (buf.length > 0) {
      const minLen = emitted === 0 ? minFirstChars : minChars;
      const softMax = emitted === 0 ? firstMaxChars : maxChars;
      let cut = findSplitIndex(buf, minLen, softMax);
      if (emitted === 0 && firstClauseChars > 0) {
        // the earliest of: a sentence end or a clause break after firstClauseChars
        const early = [findSplitIndex(buf, firstClauseChars, softMax), findClauseIndex(buf, firstClauseChars)].filter((i) => i > 0);
        if (early.length) cut = Math.min(...early);
      }
      if (cut === -1) break;
      const piece = buf.slice(0, cut).trim();
      buf = buf.slice(cut).replace(/^[ \t]+/, '');
      if (piece) {
        ready.push(piece);
        emitted++;
      }
    }
    return ready;
  }

  return {
    push(delta) {
      if (totalAccepted >= MAX_SPOKEN_CHARS) return [];
      const clean = stripFencesIncremental(String(delta || ''));
      if (!clean) return [];
      const remaining = MAX_SPOKEN_CHARS - totalAccepted;
      const slice = clean.slice(0, remaining);
      totalAccepted += slice.length;
      buf += slice;
      return drain();
    },
    flush() {
      const tail = buf.trim();
      buf = '';
      if (!tail) return [];
      emitted++;
      return [tail];
    },
  };
}

/**
 * Return an instant cached MP3 filler ("Секундочку...", "Сейчас проверю.", "Хм...") for tools or >3s thinking.
 */
async function pickFillerMp3(voice, { kind = 'thinking', slot = null, toMp3 = herVoice.toMp3 } = {}) {
  const chosenSlot = slot || (kind === 'tool' ? 'wait_sec' : (Math.random() < 0.65 ? 'wait_sec' : 'hmm'));
  const hit = herVoice.reactionWav(chosenSlot, voice);
  if (!hit) return null;
  const cacheKey = hit.reaction.file;
  let mp3 = fillerMp3Cache.get(cacheKey);
  if (!mp3) {
    mp3 = new Uint8Array(await toMp3(hit.wav));
    fillerMp3Cache.set(cacheKey, mp3);
  }
  return {
    mp3,
    slot: hit.reaction.slot,
    text: hit.reaction.text || '',
    durSec: hit.reaction.dur_s ?? null,
  };
}

/**
 * Stream-to-speech coordinator for one Live Call turn.
 * Extracts leading [voice:...]/[react:...] tags on the fly, splits into sentences, and synthesizes sequentially
 * on Radeon 780M while emitting MP3 chunks via onChunk as soon as each sentence completes.
 */
function createVoiceStream({
  voice = {},
  preset = null,
  emotion = null,
  branch = null,
  mode = null,
  reaction = null,
  signal = null,
  onTextDelta = null,
  onChunk = () => {},
  synthSentence = null,
  // onPcm(pcm, { first, text }): a continuous consumer (Opus or raw PCM to the phone) gets her 24 kHz mono
  // s16le PCM as it is synthesized, uncut and not turned into MP3 (2026-12-21)
  onPcm = null,
} = {}) {
  // qwentts.cpp keeps every reference encoded, so a short first piece costs nothing extra: her first sentence
  // (from 40 characters) starts the voice; later pieces stay long for one smooth intonation (2026-12-08)
  const splitter = createSentenceSplitter(herVoice.engine(voice) === 'qwentts'
    ? { ...QWENTTS_SPLIT, ...(typeof onPcm === 'function' && { firstClauseChars: STREAM_FIRST_CLAUSE_CHARS, ...STREAM_REST }) }
    : undefined);
  const internalAbort = new AbortController();
  const combinedSignal = signal ? AbortSignal.any([signal, internalAbort.signal]) : internalAbort.signal;

  let leadingDone = false;
  let leadingBuf = '';
  let resolvedPreset = preset ? presets.resolvePresetId(preset) : null;
  let resolvedReaction = reaction ? presets.resolveReactionSlot(reaction) : null;
  let reactionConsumed = false;
  let chunkIndex = 0;
  let queue = Promise.resolve();
  let aborted = false;

  const isAborted = () => aborted || combinedSignal.aborted;

  const defaultSynth = async (sentence, opts) => {
    const spoken = speakable(sentence);
    if (!spoken && !opts.reaction) return null;
    const wav = await herVoice.synth(spoken, voice, { ...opts, signal: combinedSignal });
    if (isAborted()) return null;
    return new Uint8Array(await herVoice.toMp3(wav));
  };
  const doSynth = synthSentence || defaultSynth;
  // her own engine streams each sentence: pieces go out as they are made (2026-12-08); a custom synth stays whole
  const streams = !synthSentence && typeof herVoice.synthStream === 'function';

  function enqueueSentence(rawSentence) {
    if (isAborted()) return;
    const text = String(rawSentence || '').trim();
    if (!text) return;
    queue = queue.then(async () => {
      if (isAborted()) return;
      const effectivePreset = resolvedPreset || presets.inferPreset(text, { emotion, branch, mode });
      if (!resolvedPreset) resolvedPreset = effectivePreset;
      const attachReaction = !reactionConsumed ? resolvedReaction : null;
      reactionConsumed = true;
      try {
        if (streams && typeof onPcm === 'function') {
          const spoken = speakable(text);
          if (!spoken && !attachReaction) return;
          let first = true;
          await herVoice.synthStream(spoken, voice, async (wav) => {
            if (isAborted()) return;
            const parsed = herVoice.parseWavPcm?.(Buffer.from(wav));
            const pcm = parsed?.pcm || parsed?.data;
            const f = parsed?.fmt || parsed;
            if (!pcm?.length) return;
            if ((f?.sampleRate && f.sampleRate !== 24000) || (f?.channels && f.channels !== 1)) return;
            chunkIndex++;
            await onPcm(pcm, { first, text: first ? text : '', preset: effectivePreset });
            first = false;
          }, { preset: effectivePreset, emotion, branch, mode, reaction: attachReaction, signal: combinedSignal, raw: true });
          return;
        }
        if (streams) {
          const spoken = speakable(text);
          if (!spoken && !attachReaction) return;
          let first = true;
          await herVoice.synthStream(spoken, voice, async (wav) => {
            if (isAborted()) return;
            const mp3 = new Uint8Array(await herVoice.toMp3(wav));
            if (isAborted()) return;
            // the sentence's text rides on its first piece; the rest carry its continuation
            // samples: the piece's exact length before MP3, so the phone can drop the encoder's 46 ms of priming
            const samples = wav.length > 44 ? (wav.length - 44) / 2 : 0;
            await onChunk({ index: chunkIndex++, text: first ? text : '', mp3, samples, preset: effectivePreset, reaction: first ? attachReaction : null, isFiller: false, continuation: !first });
            first = false;
          }, { preset: effectivePreset, emotion, branch, mode, reaction: attachReaction, signal: combinedSignal });
          return;
        }
        const mp3 = await doSynth(text, {
          preset: effectivePreset,
          emotion,
          branch,
          mode,
          reaction: attachReaction,
          signal: combinedSignal,
        });
        if (!mp3 || isAborted()) return;
        const idx = chunkIndex++;
        await onChunk({
          index: idx,
          text,
          mp3,
          preset: effectivePreset,
          reaction: attachReaction,
          isFiller: false,
        });
      } catch (err) {
        if (isAborted() || err?.name === 'AbortError') return;
        console.warn('[altair] voice-stream chunk failed:', err?.message || err);
      }
    });
  }

  function feedCleanText(piece) {
    if (!piece || isAborted()) return;
    if (typeof onTextDelta === 'function') {
      try { onTextDelta(piece); } catch {}
    }
    const sentences = splitter.push(piece);
    for (const s of sentences) enqueueSentence(s);
  }

  function parseLeadingAndFeed(rawChunk) {
    const dir = presets.extractVoiceDirectives(rawChunk);
    if (!resolvedPreset && dir.preset) resolvedPreset = dir.preset;
    if (!resolvedReaction && dir.reaction) resolvedReaction = dir.reaction;
    // Preserve trailing space on the first streamed chunk so the next delta never glues to it
    const trailingSpace = /\s+$/.exec(String(rawChunk || ''))?.[0] || '';
    const piece = dir.text ? (dir.text + trailingSpace) : '';
    if (piece) feedCleanText(piece);
  }

  return {
    pushDelta(delta) {
      if (isAborted()) return;
      const piece = String(delta || '');
      if (!piece) return;
      if (leadingDone) return feedCleanText(piece);
      leadingBuf += piece;
      const trimmed = leadingBuf.replace(/^\s+/, '');
      if (!trimmed) return;
      if (!trimmed.startsWith('[')) {
        leadingDone = true;
        const out = leadingBuf;
        leadingBuf = '';
        return feedCleanText(out);
      }
      const afterTags = trimmed.replace(/^(?:\[(?:voice|preset|emotion|react|reaction)\s*:[^\]]+\]\s*)+/i, '');
      const partialNextTag = afterTags.startsWith('[') && !afterTags.includes(']');
      if (!partialNextTag && afterTags.length > 0 && afterTags !== trimmed) {
        leadingDone = true;
        const out = leadingBuf;
        leadingBuf = '';
        return parseLeadingAndFeed(out);
      }
      if (leadingBuf.length >= 96 || (trimmed.includes(']') && afterTags === trimmed)) {
        leadingDone = true;
        const out = leadingBuf;
        leadingBuf = '';
        return parseLeadingAndFeed(out);
      }
    },

    async finish() {
      if (!isAborted()) {
        if (!leadingDone && leadingBuf) {
          leadingDone = true;
          const out = leadingBuf;
          leadingBuf = '';
          parseLeadingAndFeed(out);
        }
        const tail = splitter.flush();
        for (const s of tail) enqueueSentence(s);
        // Handle reaction-only reply (e.g. "[react:laugh_full]" with empty text)
        if (chunkIndex === 0 && !reactionConsumed && resolvedReaction && tail.length === 0) {
          queue = queue.then(async () => {
            if (isAborted() || reactionConsumed) return;
            reactionConsumed = true;
            try {
              const mp3 = await doSynth('', { reaction: resolvedReaction, signal: combinedSignal });
              if (!mp3 || isAborted()) return;
              await onChunk({
                index: chunkIndex++,
                text: '',
                mp3,
                preset: resolvedPreset,
                reaction: resolvedReaction,
                isFiller: false,
              });
            } catch {}
          });
        }
      }
      await queue;
      return {
        chunksCount: chunkIndex,
        preset: resolvedPreset,
        reaction: resolvedReaction,
        aborted: isAborted(),
      };
    },

    abort() {
      aborted = true;
      try { internalAbort.abort(); } catch {}
    },
  };
}

module.exports = {
  QWENTTS_SPLIT,
  FILLER_DELAY_MS,
  createSentenceSplitter,
  pickFillerMp3,
  createVoiceStream,
};
