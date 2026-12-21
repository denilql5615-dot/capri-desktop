'use strict';
// node analyze.cjs <series-dir>: call-path timeline per call from the PC side (ms since stand start)
const fs = require('node:fs'); const path = require('node:path');
const dir = process.argv[2];
const CALL = new Set(['/ring/answer', '/call/start', '/speak', '/audio', '/call/listen', '/call/turn', '/call/end', '/ping']);
for (const d of fs.readdirSync(dir).filter((x) => x.startsWith('call-')).sort()) {
  const s = JSON.parse(fs.readFileSync(path.join(dir, d, 'status.json'), 'utf8'));
  const newAt = new Map(); let other = 0;
  const seen = new Set(); const rows = [];
  for (const t of s.times) {
    if (t.phase === 'new-socket') newAt.set(t.socket, t.at);
    else if (t.phase === 'req') {
      const was = seen.has(t.socket); seen.add(t.socket); if (!CALL.has(t.path)) { other++; continue; }
      const fresh = !was;
      rows.push(`${t.path}@${t.at}${fresh ? '(new)' : '(reuse)'}`);
    } else if (/tts-reply|upload-on-pc|asr-response|listen-on-pc/.test(t.phase)) rows.push(`${t.phase}:${t.ms ?? t.synthMs ?? ''}`);
    for (const k of [...seen]) {} 
  }
  // a socket counts as "seen" by any request, call or not
  console.log(`${d} sockets=${s.sockets} otherReqs=${other} state=${s.state}`);
  console.log('  ' + rows.join('  '));
}
