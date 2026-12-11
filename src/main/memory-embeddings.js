'use strict';

const { setTimeout: delay } = require('node:timers/promises');

const MODEL = 'nomic-embed-text-v2-moe:latest';
const OLLAMA = 'http://127.0.0.1:11434';
const BATCH_SIZE = 4;
const MAX_CACHED = 2048;
const vectors = new Map();
let pending = new Set();
let indexing;
let foreground = 0;

const document = (card) => `search_document: ${card.title}\n${card.body.slice(0, 1000)}`;

async function available(signal) {
  // Ollama may be serving another model with MAX_LOADED_MODELS=1.
  const res = await fetch(`${OLLAMA}/api/ps`, { signal, redirect: 'error' });
  return res.ok && (await res.json()).models.every(({ model, name }) => (model || name) === MODEL);
}

async function embed(input, signal) {
  const res = await fetch(`${OLLAMA}/api/embed`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: MODEL, input, keep_alive: '30s', options: { num_gpu: 0, num_thread: 2 } }),
    signal,
    redirect: 'error',
  });
  if (!res.ok) throw new Error(`Memory embedding unavailable (${res.status})`);
  const { embeddings } = await res.json();
  if (!Array.isArray(embeddings) || embeddings.length !== input.length ||
      embeddings.some((row) => !Array.isArray(row) || !row.length || !row.every(Number.isFinite))) {
    throw new Error('Invalid memory embeddings');
  }
  return embeddings.map((row) => Float32Array.from(row));
}

async function drain() {
  try {
    while (pending.size) {
      await delay(25);
      if (foreground) continue;
      const signal = AbortSignal.timeout(8000);
      if (!await available(signal)) return;
      if (foreground) continue;
      const batch = [...pending].slice(0, BATCH_SIZE);
      const encoded = await embed(batch, signal);
      for (const [i, input] of batch.entries()) {
        pending.delete(input);
        vectors.set(input, encoded[i]);
        if (vectors.size > MAX_CACHED) vectors.delete(vectors.keys().next().value);
      }
    }
  } catch {
    // A later search can queue unfinished documents again.
  } finally {
    pending.clear();
    indexing = null;
  }
}

function index(cards, { priority = false } = {}) {
  const missing = cards.map(document).filter((input) => !vectors.has(input));
  if (priority) pending = new Set([...missing, ...pending]);
  else for (const input of missing) pending.add(input);
  if (!indexing && pending.size) indexing = drain();
  return indexing;
}

async function similarities(query, cards) {
  const scores = new Map();
  const ready = cards.map((card) => [card.file, vectors.get(document(card))]).filter(([, vector]) => vector);
  if (!ready.length) return scores;
  const signal = AbortSignal.timeout(1000);
  foreground++;
  try {
    if (!await available(signal)) return scores;
    const [needle] = await embed([`search_query: ${query.slice(0, 1000)}`], signal);
    for (const [file, vector] of ready) {
      // Ollama /api/embed returns unit vectors.
      if (vector.length === needle.length) scores.set(file, needle.reduce((sum, value, i) => sum + value * vector[i], 0));
    }
  } catch {
    // Lexical search still works without the embedding service.
  } finally {
    foreground--;
  }
  return scores;
}

module.exports = { MODEL, index, similarities };
