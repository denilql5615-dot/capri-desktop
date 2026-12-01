'use strict';

// "What's playing": a Chromaprint fingerprint made here (fpcalc, D:\Capri\tools\chromaprint) and looked up
// in AcoustID / MusicBrainz. Only the fingerprint and the duration leave the PC, never the audio; nothing is
// asked for private, 18+ or Tor material (the caller says so), and without your AcoustID key nothing runs.

const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');

const FPCALC_DIR = 'D:\\Capri\\tools\\chromaprint';
const LOOKUP = 'https://api.acoustid.org/v2/lookup';
const MIN_SCORE = 0.5; // AcoustID's own match score; below it the guess is too loose to say

function findFpcalc(dir = FPCALC_DIR) {
  if (!fs.existsSync(dir)) return null;
  const stack = [dir];
  while (stack.length) {
    const d = stack.pop();
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) stack.push(p);
      else if (/^fpcalc(\.exe)?$/i.test(e.name)) return p;
    }
  }
  return null;
}

const run = (bin, args, ms) => new Promise((resolve, reject) => {
  execFile(bin, args, { timeout: ms, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
});

/** { duration, fingerprint } of the first `seconds` of an audio file. */
async function fingerprint(file, { fpcalc = findFpcalc(), seconds = 120, execImpl = run } = {}) {
  if (!fpcalc) throw new Error('нет fpcalc (Chromaprint) в D:\\Capri\\tools\\chromaprint');
  const out = JSON.parse(await execImpl(fpcalc, ['-json', '-length', String(seconds), file], 60000));
  if (!out?.fingerprint) throw new Error('fpcalc не дал отпечатка');
  return { duration: Math.round(out.duration), fingerprint: out.fingerprint };
}

/** The best AcoustID match: { title, artist, album, score, recordingId } or null. */
async function identify(file, { key, fetchImpl = fetch, ...fp } = {}) {
  if (!key) return null;
  const { duration, fingerprint: print } = await fingerprint(file, fp);
  const body = new URLSearchParams({ client: key, meta: 'recordings releasegroups compress', duration: String(duration), fingerprint: print });
  const res = await fetchImpl(LOOKUP, { method: 'POST', body, signal: AbortSignal.timeout(15000) });
  const json = await res.json();
  if (json.status !== 'ok') throw new Error(`AcoustID: ${json.error?.message || json.status}`);
  return best(json.results);
}

function best(results = []) {
  for (const r of [...results].sort((a, b) => b.score - a.score)) {
    if (r.score < MIN_SCORE) break;
    const rec = (r.recordings || []).find((x) => x.title);
    if (!rec) continue;
    return {
      title: rec.title,
      artist: (rec.artists || []).map((a) => a.name).join(', ') || null,
      album: pickAlbum(rec.releasegroups),
      score: +r.score.toFixed(2),
      recordingId: rec.id,
    };
  }
  return null;
}

// The song's own album first, then a single or EP; compilations ("80 was prachtig!") only when nothing else.
function pickAlbum(groups = []) {
  const plain = (g) => !(g.secondarytypes || []).length;
  const rank = (g) => (g.type === 'Album' && plain(g) ? 0 : g.type === 'Single' && plain(g) ? 1 : g.type === 'EP' && plain(g) ? 2 : plain(g) ? 3 : 4);
  const best = [...groups].filter((g) => g?.title).sort((a, b) => rank(a) - rank(b))[0];
  return best?.title || null;
}

const describeMatch = (m) => (m ? `${m.artist ? `${m.artist} — ` : ''}${m.title}${m.album ? ` (${m.album})` : ''}, AcoustID ${m.score.toFixed(2)}` : '');

module.exports = { identify, fingerprint, findFpcalc, best, describeMatch, FPCALC_DIR };
