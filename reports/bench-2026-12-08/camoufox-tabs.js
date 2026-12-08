// Read Camoufox MAIN session (mozlz4) without connecting to the browser: windows -> tabs (url, title, last access).
const fs = require('fs'); const path = require('path');
function lz4block(src, outLen) { const out = Buffer.alloc(outLen); let s = 0, d = 0;
  while (s < src.length) { const tok = src[s++]; let lit = tok >> 4; if (lit === 15) { let b; do { b = src[s++]; lit += b; } while (b === 255); }
    src.copy(out, d, s, s + lit); s += lit; d += lit; if (s >= src.length) break;
    const off = src[s] | (src[s + 1] << 8); s += 2; let ml = tok & 15; if (ml === 15) { let b; do { b = src[s++]; ml += b; } while (b === 255); } ml += 4;
    for (let k = 0; k < ml; k++) { out[d] = out[d - off]; d++; } }
  return out.slice(0, d); }
function readSession(file) { const b = fs.readFileSync(file); if (b.slice(0, 8).toString('latin1') !== 'mozLz40\0') throw new Error('not mozlz4'); return JSON.parse(lz4block(b.slice(12), b.readUInt32LE(8)).toString('utf8')); }
module.exports = { readSession };
if (require.main === module) {
  const prof = process.argv[2] || path.join(process.env.APPDATA, 'camoufox', 'Profiles', 'kHOgdoNM.Profile 1');
  const f = path.join(prof, 'sessionstore-backups', 'recovery.jsonlz4');
  const st = fs.statSync(f); const s = readSession(f);
  console.log('session file', st.mtime.toTimeString().slice(0, 8));
  s.windows.forEach((w, wi) => w.tabs.forEach((t, ti) => { const e = t.entries[(t.index || 1) - 1] || {}; console.log(`w${wi} t${ti}${t.hidden ? ' hidden' : ''} last=${t.lastAccessed ? new Date(t.lastAccessed).toTimeString().slice(0, 8) : '-'} ${String(e.url || '').slice(0, 120)} | ${String(e.title || '').slice(0, 50)}`); }));
}
