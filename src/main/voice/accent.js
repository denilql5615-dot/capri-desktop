'use strict';

// Word stress for her voice (2026-12-08). Qwen3-TTS reads the acute accent and "+" as garbage, but a stressed vowel
// written as a capital letter («замОк» / «зАмок») moves the stress, and the words stay intact. RUAccent (a Python
// process with its own venv, accent_server.py) places the stress; here "+а" becomes "А" in words of two or more
// vowels. By ear (Danyal): «произношение раз в 10 грамотнее». ~50 ms a line once loaded (~4 s, with her voice), 1.05 GB.
// Whatever fails or is slow, the line goes out as it was.

const path = require('node:path');
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const readline = require('node:readline');

const DEFAULTS = {
  accentPython: 'D:\\Capri\\tools\\ruaccent-venv\\Scripts\\python.exe',
  accentTimeoutMs: 400, // a line takes ~50 ms
  // 'off' (default since 21.12, Danyal by ear: Qwen's own stresses sound best, in calls and in the chat voice):
  // the line as written, RUAccent never starts. 'model': RUAccent on homographs + fixes dictionary; 'dict': only
  // our stress-fixes.json. Both stay for a config that asks for them.
  accentMode: 'off',
};
const FIXES = (() => {
  try {
    const j = require('./stress-fixes.json');
    return Object.fromEntries(Object.entries(j).filter(([k]) => !k.startsWith('_')).map(([k, v]) => [k.toLowerCase(), v]));
  } catch { return {}; }
})();

/** Our fixes dictionary alone: a word lookup, no model. */
function dictStress(text) {
  return capitalize(String(text).replace(/[А-Яа-яЁё]+/g, (w) => FIXES[w.toLowerCase()] || w));
}
const SCRIPT = path.join(__dirname, 'accent_server.py');
const VOWELS = 'аеёиоуыэюяАЕЁИОУЫЭЮЯ';

let proc = null;
let ready = null;
let loaded = false; // the model answered "ready"
let seq = 0;
const waiting = new Map();

const opt = (voice, k) => voice?.[k] ?? DEFAULTS[k];
const available = (voice) => opt(voice, 'accentMode') === 'model' && fs.existsSync(opt(voice, 'accentPython'));

/**
 * "+" before a vowel -> that vowel in capitals, only in words with two or more vowels. A word that gets a stress
 * capital is lowercased first: two capitals in one word («СейчАс», «МаЯк» at the start of a sentence) made the
 * engine stumble — «СейчАс» came out as a Latin «S» (21.12).
 */
function capitalize(marked) {
  return String(marked).replace(/[А-Яа-яЁё+]+/g, (word) => {
    const plain = word.replace(/\+/g, '');
    const vowels = [...plain].filter((c) => VOWELS.includes(c)).length;
    if (vowels < 2 || !word.includes('+')) return plain;
    return word.toLowerCase().replace(/\+([аеёиоуыэюя])/g, (_, v) => v.toUpperCase()).replace(/\+/g, '');
  });
}

function start(voice) {
  if (ready) return ready;
  if (!available(voice)) return Promise.resolve(false);
  proc = spawn(opt(voice, 'accentPython'), ['-X', 'utf8', SCRIPT], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  const p = proc;
  ready = new Promise((resolve) => {
    const rl = readline.createInterface({ input: p.stdout });
    rl.on('line', (line) => {
      let msg; try { msg = JSON.parse(line); } catch { return; }
      if (msg.ready) { loaded = true; return resolve(true); }
      const w = waiting.get(msg.id);
      if (w) { waiting.delete(msg.id); w(msg.text || null); }
    });
    p.on('exit', () => {
      if (proc === p) { proc = null; ready = null; loaded = false; }
      for (const w of waiting.values()) w(null);
      waiting.clear();
      resolve(false);
    });
    p.on('error', () => resolve(false));
  });
  return ready;
}

function stop() {
  if (proc) { try { proc.kill(); } catch {} }
  proc = null; ready = null; loaded = false;
}

/** The line with its stresses as capitals, or the line itself when RUAccent is missing, down or slow. */
async function stress(text, voice) {
  const src = String(text || '');
  const mode = opt(voice, 'accentMode');
  if (mode === 'off') return src;
  if (mode === 'dict') return dictStress(src);
  if (!src.trim() || !available(voice)) return src;
  start(voice);
  if (!loaded) return src; // still loading (~4 s after her voice starts): this line goes as it is, without waiting
  const id = ++seq;
  const answer = new Promise((resolve) => {
    waiting.set(id, resolve);
    try { proc.stdin.write(`${JSON.stringify({ id, text: src })}\n`); } catch { waiting.delete(id); resolve(null); }
  });
  const marked = await Promise.race([answer, new Promise((r) => setTimeout(() => r(null), opt(voice, 'accentTimeoutMs')).unref?.())]);
  waiting.delete(id);
  return marked ? capitalize(marked) : src;
}

module.exports = { DEFAULTS, capitalize, stress, start, stop, available, dictStress };
