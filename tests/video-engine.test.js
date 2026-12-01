'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  formatSec,
  parseSubtitles,
  formatAudioEvents,
  watchVideo,
  analyzeLocalMedia,
  ytCookieArgs,
} = require('../src/main/video-engine');

test('parseSubtitles removes VTT headers, duplicate rolling lines, and keeps timestamps', () => {
  const vtt = [
    'WEBVTT',
    'Kind: captions',
    'Language: ru',
    '',
    '00:00:01.000 --> 00:00:03.000',
    '<00:00:01.200><c>Привет</c> мир',
    '',
    '00:00:03.000 --> 00:00:05.000',
    'Привет мир',
    '',
    '00:00:05.500 --> 00:00:08.000',
    'Показываю фичу',
  ].join('\n');
  const parsed = parseSubtitles(vtt);
  assert.equal(parsed, '[00:01] Привет мир\n[00:05] Показываю фичу');
  assert.equal(formatSec(125), '02:05');
  assert.equal(formatSec(3661), '1:01:01');
});

test('formatAudioEvents formats music, laughter, and SFX timeline in Russian', () => {
  const text = formatAudioEvents([
    { startSec: 0, endSec: 5, labels: [{ tag: 'Music', ru: 'музыка', score: 0.81 }, { tag: 'Laughter', ru: 'смех', score: 0.42 }] },
    { startSec: 5, endSec: 10, labels: [{ tag: 'Boom', ru: 'бас/удар', score: 0.65 }] },
  ]);
  assert.equal(text, '[00:00–00:05] музыка (81%), смех (42%)\n[00:05–00:10] бас/удар (65%)');
});

test('watchVideo extracts subtitles first without forcing Whisper and falls back to browserCapture when yt-dlp fails', async () => {
  // Case 1: YouTube video with subtitles available -> skips Whisper, extracts frames & AudioSet events
  let dlCalled = false;
  const subVtt = 'WEBVTT\n\n00:00:02.000 --> 00:00:04.000\nТестовые субтитры ролика';
  const execMock = async (bin, args) => {
    const joined = args.join(' ');
    if (joined.includes('--skip-download')) {
      const outIdx = args.indexOf('-o');
      const tpl = args[outIdx + 1];
      fs.writeFileSync(tpl.replace('%(ext)s', 'ru.vtt'), subVtt);
      return { stdout: JSON.stringify({ title: 'Demo YT', uploader: 'Tester', duration: 25, is_live: false }), stderr: '' };
    }
    if (joined.includes('bestvideo')) {
      dlCalled = true;
      const outIdx = args.indexOf('-o');
      fs.writeFileSync(args[outIdx + 1], Buffer.alloc(2048, 1));
      return { stdout: '', stderr: '' };
    }
    if (joined.includes('-ar')) {
      const wavOut = args.at(-1);
      fs.writeFileSync(wavOut, Buffer.alloc(256, 0));
      return { stdout: '', stderr: '' };
    }
    if (joined.includes('format=duration')) return { stdout: '25\n', stderr: '' };
    const outImg = args.at(-1);
    fs.writeFileSync(outImg, Buffer.from('jpegbytes'));
    return { stdout: '', stderr: '' };
  };

  let whisperHit = false;
  const r1 = await watchVideo({
    url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    execImpl: execMock,
    fetchImpl: async () => { whisperHit = true; return { ok: true, json: async () => ({ text: 'should skip' }) }; },
    classifyAudio: async () => ({ events: [{ startSec: 0, endSec: 5, labels: [{ tag: 'Music', ru: 'музыка', score: 0.9 }] }] }),
  });
  assert.equal(r1.ok, true);
  assert.equal(dlCalled, true);
  assert.equal(whisperHit, false, 'must skip Whisper when captions were already extracted');
  assert.equal(r1.subtitleSource, 'captions');
  assert.match(r1.transcript, /Тестовые субтитры/);
  assert.equal(r1.audioEvents[0].labels[0].ru, 'музыка');
  assert.ok(r1.sheetsBase64.length >= 1);

  // Case 2: Private/blob embedded player -> yt-dlp fails, browserCapture supplies burst frames -> tiles sheet
  const bDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bcap-test-'));
  const f1 = path.join(bDir, 'a.png');
  fs.writeFileSync(f1, Buffer.from('pngbytes'));
  const r2 = await watchVideo({
    url: 'https://site.example/reels/999',
    execImpl: async (bin, args) => {
      if (args.includes('--skip-download') || args.includes('bestvideo')) throw new Error('unsupported URL');
      const out = args.at(-1);
      fs.writeFileSync(out, Buffer.from('tilejpg'));
      return { stdout: '', stderr: '' };
    },
    browserCapture: async () => ({ framePaths: [f1], frameDir: bDir, title: 'Reels Blob', url: 'https://site.example/reels/999' }),
  });
  assert.equal(r2.ok, true);
  assert.equal(r2.source, 'browser-capture');
  assert.equal(r2.sheetsBase64.length, 1);
  assert.equal(fs.existsSync(bDir), false, 'must clean up temporary browserCapture frameDir');
});

test('analyzeLocalMedia returns clean error when file does not exist', async () => {
  const res = await analyzeLocalMedia('Z:\\no\\such\\video.mp4');
  assert.equal(res.ok, false);
});

test('ytCookieArgs lends the browser cookies to YouTube links only', () => {
  const from = 'firefox:C:/profiles/main';
  assert.deepEqual(ytCookieArgs('https://www.youtube.com/watch?v=x', from), ['--cookies-from-browser', from]);
  assert.deepEqual(ytCookieArgs('https://youtu.be/x', from), ['--cookies-from-browser', from]);
  assert.deepEqual(ytCookieArgs('https://m.youtube.com/shorts/x', from), ['--cookies-from-browser', from]);
  assert.deepEqual(ytCookieArgs('https://vimeo.com/1', from), []);
  assert.deepEqual(ytCookieArgs('https://evil-youtube.com/watch', from), []);
  assert.deepEqual(ytCookieArgs('https://www.youtube.com/watch?v=x', ''), []);
  assert.deepEqual(ytCookieArgs('not a url', from), []);
});

test('watchVideo passes the cookies to every yt-dlp call for a YouTube link', async () => {
  const seen = [];
  await watchVideo({
    url: 'https://www.youtube.com/watch?v=abc',
    ytCookiesFrom: 'firefox:P',
    ytDlpBin: 'yt-dlp',
    execImpl: async (bin, args) => { if (bin === 'yt-dlp') seen.push(args); throw new Error('stop'); },
  });
  assert.ok(seen.length >= 1);
  for (const args of seen) {
    const i = args.indexOf('--cookies-from-browser');
    assert.ok(i >= 0 && args[i + 1] === 'firefox:P' && i < args.indexOf('--'), 'cookies go before the URL separator');
  }
});

test('mergeSpeakerLines joins one voice turn; fitTranscript keeps the whole timeline and saves the full text', () => {
  const { mergeSpeakerLines, fitTranscript } = require('../src/main/video-engine');
  const t = mergeSpeakerLines([
    { start: 1, end: 3, speaker: 'Голос 1', text: 'Привет.' },
    { start: 3.5, end: 6, speaker: 'Голос 1', text: 'Как дела?' },
    { start: 7, end: 9, speaker: 'Голос 2', text: 'Норм.' },
  ]);
  assert.strictEqual(t, '[00:01] Голос 1: Привет. Как дела?\n[00:07] Голос 2: Норм.');
  const long = Array.from({ length: 600 }, (_, i) => `[${i}] строка номер ${i} с каким-то текстом`).join('\n');
  const fit = fitTranscript(long, 3000, { saveDir: fs.mkdtempSync(path.join(os.tmpdir(), 'fit-')) });
  assert.ok(fit.text.length <= 3000);
  assert.match(fit.text, /\[0\] /);
  assert.match(fit.text, /\[5\d\d\] /, 'the last part of the video is represented');
  assert.strictEqual(fs.readFileSync(fit.file, 'utf8'), long);
  assert.deepStrictEqual(fitTranscript('коротко', 3000), { text: 'коротко', file: '' });
});

test('analyzeMediaAudio reaches the ears for a recording of odd length (timeout must be an integer)', async () => {
  const { analyzeMediaAudio } = require('../src/main/video-engine');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ears-len-'));
  let asked = false;
  const res = await analyzeMediaAudio(path.join(dir, 'in.mp4'), dir, {
    execImpl: async (bin, args) => { fs.writeFileSync(args.at(-1), Buffer.alloc(32000 * 1227 + 17, 1)); return { stdout: '', stderr: '' }; },
    fetchImpl: async () => { asked = true; return { ok: true, json: async () => ({ segments: [{ start: 0, end: 2, speaker: 'Голос 1', text: 'привет' }], events: [] }) }; },
  });
  assert.ok(asked, 'the ears were called');
  assert.match(res.transcript, /привет/);
});
