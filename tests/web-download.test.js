'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { downloadWebFiles, isUnsafeHost, isExecutableName, filenameFromHeaders } = require('../src/main/web-download');

test('isUnsafeHost blocks loopback, private LAN, link-local, and .onion hosts', () => {
  for (const host of ['localhost', '127.0.0.1', '192.168.0.107', '10.0.0.5', '172.16.1.2', '169.254.1.1', '::1', 'foo.local', 'site.onion']) {
    assert.equal(isUnsafeHost(host), true, `expected ${host} blocked`);
  }
  assert.equal(isUnsafeHost('2ch.hk'), false);
  assert.equal(isUnsafeHost('cdn.example.org'), false);
});

test('filenameFromHeaders prefers content-disposition filename and MIME extension', () => {
  const headers = {
    get(k) {
      if (k === 'content-disposition') return 'attachment; filename="clip.webm"';
      if (k === 'content-type') return 'video/webm';
      return '';
    },
  };
  assert.equal(filenameFromHeaders(headers, new URL('https://example.com/get?id=1')), 'clip.webm');

  const noDisp = { get: (k) => (k === 'content-type' ? 'image/webp; charset=binary' : '') };
  assert.equal(filenameFromHeaders(noDisp, new URL('https://example.com/pic')), 'pic.webp');
});

test('downloadWebFiles saves images/videos, rejects HTML pages masquerading as files, and asks confirmation for executables', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capri-dl-'));
  try {
    const asked = [];
    const artifacts = [];
    const fetchImpl = async (url) => {
      if (url.endsWith('.webm')) {
        return {
          ok: true,
          url,
          headers: { get: (k) => (k === 'content-type' ? 'video/webm' : '4') },
          arrayBuffer: async () => Buffer.from([1, 2, 3, 4]),
        };
      }
      if (url.includes('gate.mp4')) {
        return {
          ok: true,
          url,
          headers: { get: (k) => (k === 'content-type' ? 'text/html; charset=utf-8' : '20') },
          arrayBuffer: async () => Buffer.from('<html>captcha</html>'),
        };
      }
      if (url.endsWith('.exe')) {
        return {
          ok: true,
          url,
          headers: { get: (k) => (k === 'content-type' ? 'application/octet-stream' : '2') },
          arrayBuffer: async () => Buffer.from('MZ'),
        };
      }
      return { ok: false, status: 404, headers: { get: () => '' } };
    };

    const res = await downloadWebFiles({
      urls: [
        'https://cdn.example.org/thread/clip.webm',
        'https://cdn.example.org/gate.mp4',
        'https://cdn.example.org/setup.exe',
        'http://127.0.0.1/secret.bin',
        'http://site.onion/pic.jpg',
      ],
      downloadsDir: dir,
      fetchImpl,
      askUser: async (prompt) => { asked.push(prompt); return 'no'; },
      registerArtifact: (p, meta) => { const art = { id: 'a1', path: p, ...meta }; artifacts.push(art); return art; },
    });

    assert.equal(res.ok, true);
    assert.equal(res.files.length, 1);
    assert.equal(res.files[0].name, 'clip.webm');
    assert.equal(fs.existsSync(res.files[0].path), true);
    assert.equal(artifacts.length, 1);
    assert.equal(asked.length, 1);
    assert.equal(isExecutableName('setup.exe'), true);
    assert.ok(res.errors.some((e) => /HTML-страницу/.test(e)));
    assert.ok(res.errors.some((e) => /отменено пользователем/.test(e)));
    assert.ok(res.errors.some((e) => /запрещены/.test(e)));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('downloadWebFiles infers ?format=jpg, falls back to browser session on 403/HTML, and uses yt-dlp for video pages', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capri-dl-fb-'));
  try {
    assert.equal(
      filenameFromHeaders({ get: () => '' }, new URL('https://pbs.twimg.com/media/AbCdEfG?format=jpg&name=large')),
      'AbCdEfG.jpg',
    );

    const ytPath = path.join(dir, 'yt-sample.mp4');
    fs.writeFileSync(ytPath, Buffer.from('FAKE_MP4_DATA'));
    const browserCalls = [];
    const ytCalls = [];
    const artifacts = [];

    const res = await downloadWebFiles({
      urls: [
        'https://pbs.twimg.com/media/Pic123?format=png&name=large',
        'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      ],
      pageUrl: 'https://x.com/user/status/1',
      downloadsDir: dir,
      fetchImpl: async (url) => {
        if (url.includes('pbs.twimg.com')) return { ok: false, status: 403, headers: { get: () => '' } };
        return { ok: true, url, headers: { get: (k) => (k === 'content-type' ? 'text/html; charset=utf-8' : '') }, arrayBuffer: async () => Buffer.from('<html></html>') };
      },
      browserFallback: async (url, refPage) => {
        browserCalls.push({ url, refPage });
        if (url.includes('pbs.twimg.com')) {
          return { ok: true, base64: Buffer.from([137, 80, 78, 71]).toString('base64'), mime: 'image/png', finalUrl: url };
        }
        return { ok: false };
      },
      ytDlpFallback: async (url) => {
        ytCalls.push(url);
        return { ok: true, paths: [ytPath] };
      },
      registerArtifact: (p, meta) => { const art = { id: `a-${artifacts.length + 1}`, path: p, ...meta }; artifacts.push(art); return art; },
    });

    assert.equal(res.ok, true);
    assert.equal(res.errors.length, 0);
    assert.equal(res.files.length, 2);
    assert.equal(res.files[0].name, 'Pic123.png');
    assert.equal(res.files[1].name, 'yt-sample.mp4');
    assert.deepEqual(browserCalls, [{ url: 'https://pbs.twimg.com/media/Pic123?format=png&name=large', refPage: 'https://x.com/user/status/1' }]);
    assert.deepEqual(ytCalls, ['https://www.youtube.com/watch?v=dQw4w9WgXcQ']);
    assert.equal(artifacts.length, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
