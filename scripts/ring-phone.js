#!/usr/bin/env node
'use strict';

// Ring Danyal's phone through Altair (2026-12-21).
//   node scripts/ring-phone.js --from claude "Сборка готова, нужно твоё слово на пуш."
// Options: --from claude|codex|altair|gemini|antigravity, --title "...", --ttl 45, --no-wait.
// Waits for the answer and prints accepted / declined / missed. Exit code 0 only when accepted.
// Talks to Altair's loopback hook port (127.0.0.1:47823, CAPRI_PORT overrides); nothing leaves the PC.

const PORT = Number(process.env.CAPRI_PORT) || 47823;
const BASE = `http://127.0.0.1:${PORT}`;

function parseArgs(argv) {
  const out = { from: 'altair', title: '', ttl: 45, wait: true, text: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--from') out.from = argv[++i] || out.from;
    else if (a === '--title') out.title = argv[++i] || '';
    else if (a === '--ttl') out.ttl = Number(argv[++i]) || out.ttl;
    else if (a === '--no-wait') out.wait = false;
    else out.text.push(a);
  }
  out.text = out.text.join(' ').trim();
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.text) {
    console.error('Usage: node scripts/ring-phone.js [--from claude] [--title "..."] [--ttl 45] [--no-wait] "текст звонка"');
    process.exit(2);
  }
  let res;
  try {
    res = await fetch(`${BASE}/ring`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ from: args.from, title: args.title, text: args.text, ttlSec: args.ttl }),
    });
  } catch (err) {
    console.error(`Altair is not reachable on ${BASE}: ${err.message}`);
    process.exit(3);
  }
  const ring = await res.json().catch(() => ({}));
  if (!ring.ok) {
    console.error(`Ring refused: ${ring.error || res.status}`);
    process.exit(4);
  }
  console.log(`ringing ${ring.id}`);
  if (!args.wait) return;
  for (;;) {
    await new Promise((r) => setTimeout(r, 1500));
    const s = await fetch(`${BASE}/ring/status?id=${encodeURIComponent(ring.id)}`).then((r) => r.json()).catch(() => null);
    if (!s || !s.ok) { console.log('unknown'); process.exit(5); }
    if (s.state !== 'ringing') {
      console.log(s.state);
      process.exit(s.state === 'accepted' || s.state === 'ended' ? 0 : 1);
    }
  }
}

main();
