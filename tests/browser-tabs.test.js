'use strict';

// Her tabs close for real (2026-12-09): a page whose close failed in silence kept playing video and Camoufox
// grew to 15.9 GB during the bench. Fake pages stand in for Camoufox: no browser is started here.
const test = require('node:test');
const assert = require('node:assert');
const { shutTab, sweepHerWindow, actTabs, ACT_KEEP_MS, WINDOW_MARK } = require('../src/main/browser');

function fakePage(url, { windowId = 1, closeFails = 0, hang = false } = {}) {
  const p = {
    _url: url, closed: false, closeTries: 0, paused: 0, blanked: false,
    url() { return this._url; },
    isClosed() { return this.closed; },
    mainFrame() { return { browsingContext: { windowId } }; },
    async evaluate() { this.paused += 1; },
    async goto(u) { this._url = u; this.blanked = u === 'about:blank'; },
    close() {
      this.closeTries += 1;
      if (hang) return new Promise(() => {});
      if (this.closeTries <= closeFails) return Promise.reject(new Error('busy'));
      this.closed = true; return Promise.resolve();
    },
  };
  return p;
}
const win = (pages, anchor) => ({ anchor, bc: { pages: async () => pages } });

test('shutTab stops media, empties the page and closes it', async () => {
  const p = fakePage('https://www.youtube.com/watch?v=x');
  assert.equal(await shutTab(p), true);
  assert.ok(p.paused >= 1); assert.ok(p.blanked); assert.ok(p.closed);
});

test('shutTab reports a tab that refused to close, and a hung close does not hang the job', async () => {
  assert.equal(await shutTab(fakePage('https://a.example', { closeFails: 1 })), false);
  const t0 = Date.now();
  assert.equal(await shutTab(fakePage('https://b.example', { hang: true })), false);
  assert.ok(Date.now() - t0 < 6000);
});

test('sweep closes leftovers in her window only, keeps her mark, Claude/Gemini and your own windows', async () => {
  const anchor = fakePage(`data:text/html,${encodeURIComponent(WINDOW_MARK)}`);
  const left = fakePage('https://www.youtube.com/watch?v=y');
  const claude = fakePage('https://claude.ai/new');
  const gemini = fakePage('https://gemini.google.com/app/1');
  const yours = fakePage('https://news.example', { windowId: 2 });
  const n = await sweepHerWindow(win([anchor, left, claude, gemini, yours], anchor));
  assert.equal(n, 1);
  assert.ok(left.closed);
  for (const p of [anchor, claude, gemini, yours]) assert.equal(p.closed, false);
});

test('a recent web action keeps its tab (media paused); an old one is closed', async () => {
  const anchor = fakePage('data:text/html,x');
  const fresh = fakePage('https://form.example/step1');
  const old = fakePage('https://form.example/old');
  const now = Date.now();
  actTabs.set(fresh, now - 1000);
  actTabs.set(old, now - ACT_KEEP_MS - 1000);
  await sweepHerWindow(win([anchor, fresh, old], anchor), undefined, now);
  assert.equal(fresh.closed, false); assert.ok(fresh.paused >= 1);
  assert.ok(old.closed); assert.equal(actTabs.has(old), false);
  actTabs.clear();
});
