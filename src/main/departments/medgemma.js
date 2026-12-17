'use strict';

// MedGemma 2 26B-A4B UD-IQ3_S on PolyStrata (polystrata.js spec 'medgemma'), off Ollama's llama-server
// (Danyal 2026-12-17). The caller (departments/index.js) has already parked Inkling; the engine is switched back
// to Inkling right after the answer by her warm-up, and sleeps on its own when idle.

const { freemem } = require('node:os');
const polystrata = require('../polystrata');

const model = 'medgemma-2-26b-a4b';
const available = () => polystrata.available('medgemma');

function stop() {
  if (polystrata.runningSpec() === 'medgemma') return polystrata.sleep('quit');
  return Promise.resolve(false);
}

function ramGuard(abort) {
  let low = 0;
  return (free) => {
    low = free < 2 * 1024 ** 3 ? low + 1 : 0;
    if (low === 5) abort(new Error('MedGemma остановлена: свободно менее 2 ГиБ RAM в течение 5 секунд.'));
  };
}

/** One text turn: { text, usage }. Throws when the answer is cut or empty, so the caller can fall back. */
async function generate(messages, signal) {
  signal?.throwIfAborted();
  if (!available()) throw new Error('MedGemma или её токенизатор не установлены.');
  const controller = new AbortController();
  const active = AbortSignal.any([controller.signal, AbortSignal.timeout(240000), ...(signal ? [signal] : [])]);
  const check = ramGuard((err) => controller.abort(err));
  const timer = setInterval(() => check(freemem()), 1000);
  try {
    // 2048 tokens: the engine gives the thinking a part of it and wraps it up in time for the answer
    const turn = await polystrata.chatTurn({ spec: 'medgemma', messages, numPredict: 2048, think: 'medium' }, () => {}, active);
    const text = String(turn?.text || '').trim();
    const reason = turn?.usage?.doneReason;
    if (!text || (reason && reason !== 'stop')) {
      throw new Error(`MedGemma не завершила ответ (${reason || 'пусто'}, ${turn?.usage?.evalTokens ?? '?'} токенов)`);
    }
    return { text, usage: { ...turn.usage, model } };
  } catch (error) {
    if (controller.signal.aborted) throw controller.signal.reason;
    throw error;
  } finally {
    clearInterval(timer);
  }
}

module.exports = { available, model, generate, stop, ramGuard };
