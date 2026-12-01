'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const musicId = require('../src/main/ears/music-id');
const videoEngine = require('../src/main/video-engine');

const ACOUSTID = {
  status: 'ok',
  results: [
    { score: 0.31, recordings: [{ id: 'weak', title: 'Something else' }] },
    { score: 0.94, recordings: [{ id: 'r1', title: 'Paranoid', artists: [{ name: 'Black Sabbath' }], releasegroups: [{ title: 'Paranoid' }] }] },
  ],
};

test('music-id: no key, no lookup; a key sends only the fingerprint and takes the best match above 0.5', async () => {
  assert.strictEqual(await musicId.identify('x.wav', {}), null);
  let sent = null;
  const m = await musicId.identify('x.wav', {
    key: 'k123', fpcalc: 'fpcalc.exe',
    execImpl: async (bin, args) => { assert.deepStrictEqual(args.slice(0, 3), ['-json', '-length', '120']); return JSON.stringify({ duration: 172.4, fingerprint: 'AQAA' }); },
    fetchImpl: async (url, init) => { sent = Object.fromEntries(init.body); return { json: async () => ACOUSTID }; },
  });
  assert.deepStrictEqual(sent, { client: 'k123', meta: 'recordings releasegroups compress', duration: '172', fingerprint: 'AQAA' });
  assert.deepStrictEqual(m, { title: 'Paranoid', artist: 'Black Sabbath', album: 'Paranoid', score: 0.94, recordingId: 'r1' });
  assert.strictEqual(musicId.describeMatch(m), 'Black Sabbath — Paranoid (Paranoid), AcoustID 0.94');
  assert.strictEqual(musicId.best([{ score: 0.4, recordings: [{ title: 'loose' }] }]), null);
  const album = musicId.best([{ score: 0.98, recordings: [{ id: 'x', title: 'Never Gonna Give You Up', artists: [{ name: 'Rick Astley' }], releasegroups: [
    { title: '80 was prachtig!', type: 'Album', secondarytypes: ['Compilation'] }, { title: 'Never Gonna Give You Up', type: 'Single' }, { title: 'Whenever You Need Somebody', type: 'Album' }] }] }]);
  assert.strictEqual(album.album, 'Whenever You Need Somebody'); // the song's own album, not a compilation
});

test('video engine: ears summary music + identifyMusic -> the music line names the track', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mid-'));
  const media = path.join(dir, 'song.mp3'); fs.writeFileSync(media, 'x');
  try {
    const r = await videoEngine.analyzeLocalMedia(media, {
      audioOnly: true,
      execImpl: async (bin, args) => { fs.writeFileSync(args.at(-1), Buffer.alloc(256, 1)); return { stdout: '', stderr: '' }; },
      fetchImpl: async () => ({ ok: true, json: async () => ({ text: '', segments: [], events: [], summary: { music: { seconds: 30, spans: [{ start: 0, end: 30 }], genres: [{ label: 'метал', score: 0.2 }], moods: [], parts: [] } } }) }),
      identifyMusic: async () => ({ title: 'Paranoid', artist: 'Black Sabbath', album: null, score: 0.94 }),
    });
    assert.strictEqual(r.music.track.title, 'Paranoid');
    assert.match(videoEngine.formatAudioEvents(r.audioEvents), /музыка — трек: Black Sabbath — Paranoid, AcoustID 0\.94; метал/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
