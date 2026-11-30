'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

class Element {
  constructor(tag) {
    this.tagName = tag;
    this.children = [];
    this.listeners = new Map();
    this.className = '';
    this.textContent = '';
    this.innerHTML = '';
    this.style = {};
    this.dataset = {};
  }
  append(...nodes) {
    for (const n of nodes) this.children.push(n);
  }
  addEventListener(type, fn) {
    this.listeners.set(type, fn);
  }
  click() {
    this.listeners.get('click')?.();
  }
}

test('step-icons exports 24 stroke icons and returns empty string for unknown keys', async () => {
  const { iconSvg, STEP_ICONS } = await import('../src/renderer/js/step-icons.js');
  const expected = [
    'terminal', 'docker', 'server', 'phone', 'pc', 'search', 'web', 'memory',
    'book', 'news', 'play', 'design', 'slides', 'doc', 'sheet', 'image',
    'video', 'code', 'mail', 'link', 'github', 'health', 'sparkle', 'attach',
  ];
  for (const key of expected) {
    const svg = iconSvg(key);
    assert.ok(svg.startsWith('<svg ') && svg.includes('stroke="currentColor"'), `missing icon ${key}`);
  }
  assert.equal(Object.keys(STEP_ICONS).length, 24);
  assert.equal(iconSvg('nonexistent'), '');
});

test('artifact-cards pure helpers format sizes, bound lines, and classify kinds/links', async () => {
  const { formatBytes, firstLines, guessKindFromName, isSafeHttpUrl, isOnionLink } =
    await import('../src/renderer/js/artifact-cards.js');

  assert.equal(formatBytes(512), '512 Б');
  assert.equal(formatBytes(2048), '2 КБ');
  assert.equal(formatBytes(1572864), '1.5 МБ');

  const sample = Array.from({ length: 35 }, (_, i) => `line ${i + 1}`).join('\n');
  const sliced = firstLines(sample, 30);
  assert.equal(sliced.truncated, true);
  assert.equal(sliced.total, 35);
  assert.ok(sliced.preview.endsWith('line 30\n…'));

  assert.equal(guessKindFromName('diagram.svg'), 'image');
  assert.equal(guessKindFromName('clip.mp4'), 'video');
  assert.equal(guessKindFromName('deck.pptx'), 'slides');
  assert.equal(guessKindFromName('data.xlsx'), 'sheet');
  assert.equal(guessKindFromName('app.js'), 'code');

  assert.equal(isSafeHttpUrl('https://example.com/a'), true);
  assert.equal(isSafeHttpUrl('javascript:alert(1)'), false);
  assert.equal(isOnionLink({ url: 'http://abc.onion/test', domain: 'abc.onion', kind: 'onion' }), true);
  assert.equal(isOnionLink({ url: 'https://example.com', domain: 'example.com', kind: 'web' }), false);
});

test('renderArtifacts renders image via <img>, video, doc/slides buttons, and non-clickable onion chips', async (t) => {
  const { renderArtifacts } = await import('../src/renderer/js/artifact-cards.js');
  global.document = { createElement: (tag) => new Element(tag) };
  t.after(() => { delete global.document; });

  const opened = [];
  const revealed = [];
  const visited = [];
  const host = {
    artifacts: {
      src: async (id) => `capri://files/${id}`,
      open: (id) => opened.push(id),
      reveal: (id) => revealed.push(id),
    },
    chatsOpenLink: (url) => visited.push(url),
  };

  const container = new Element('div');
  const wrap = renderArtifacts(
    container,
    [
      { id: 'img1', kind: 'image', name: 'chart.svg', size: 1200 },
      { id: 'vid1', kind: 'video', name: 'clip.mp4', size: 4096 },
      { id: 'ppt1', kind: 'slides', name: 'deck.pptx', size: 8192, editUrl: 'http://127.0.0.1:5100/edit/1' },
    ],
    [
      { url: 'https://example.com/docs', domain: 'example.com', label: 'Docs', kind: 'web' },
      { url: 'http://secret123.onion/page', domain: 'secret123.onion', label: 'Hidden', kind: 'onion' },
    ],
    { host },
  );

  await new Promise((r) => setTimeout(r, 10));

  assert.ok(wrap);
  const [itemsGrid, linksRow] = wrap.children;
  assert.equal(itemsGrid.children.length, 3);

  const imgEl = itemsGrid.children[0].children[0];
  assert.equal(imgEl.tagName, 'img');
  assert.equal(imgEl.src, 'capri://files/img1');
  imgEl.click();
  assert.deepEqual(opened, ['img1']);

  const videoEl = itemsGrid.children[1].children[0];
  assert.equal(videoEl.tagName, 'video');
  assert.equal(videoEl.controls, true);
  assert.equal(videoEl.preload, 'metadata');
  assert.equal(videoEl.src, 'capri://files/vid1');

  const slidesActions = itemsGrid.children[2].children[1].children;
  assert.deepEqual(slidesActions.map((b) => b.textContent), ['Открыть', 'Показать в папке', 'Редактор']);
  slidesActions[1].click();
  slidesActions[2].click();
  assert.deepEqual(revealed, ['ppt1']);
  assert.deepEqual(visited, ['http://127.0.0.1:5100/edit/1']);

  assert.equal(linksRow.children.length, 2);
  assert.equal(linksRow.children[0].tagName, 'button');
  linksRow.children[0].click();
  assert.deepEqual(visited, ['http://127.0.0.1:5100/edit/1', 'https://example.com/docs']);

  assert.equal(linksRow.children[1].tagName, 'span');
  assert.ok(linksRow.children[1].className.includes('is-onion'));
});

test('renderArtifacts attaches save, copy, reveal, and confirm-delete buttons on media cards', async (t) => {
  const { renderArtifacts } = await import('../src/renderer/js/artifact-cards.js');
  global.document = { createElement: (tag) => new Element(tag) };
  t.after(() => { delete global.document; });

  const saved = [];
  const copied = [];
  const revealed = [];
  const removed = [];
  const host = {
    artifacts: {
      src: async (id) => `capri://files/${id}`,
      open: () => {},
      save: (id) => saved.push(id),
      copy: async (id) => { copied.push(id); return true; },
      reveal: (id) => revealed.push(id),
      remove: async (id) => { removed.push(id); return { ok: true }; },
    },
  };

  const container = new Element('div');
  const wrap = renderArtifacts(container, [{ id: 'img1', kind: 'image', name: 'pic.png', size: 512 }], [], { host });
  await new Promise((r) => setTimeout(r, 10));

  const card = wrap.children[0].children[0];
  card.remove = () => {};
  const actionBtns = card.children[1].children;
  assert.deepEqual(actionBtns.map((b) => b.textContent), ['Сохранить', 'Копировать', 'В папке', 'Удалить']);
  actionBtns[0].click();
  await actionBtns[1].click();
  actionBtns[2].click();
  assert.deepEqual(saved, ['img1']);
  assert.deepEqual(copied, ['img1']);
  assert.deepEqual(revealed, ['img1']);

  await actionBtns[3].click();
  assert.equal(actionBtns[3].textContent, 'Точно удалить?');
  assert.deepEqual(removed, []);
  await actionBtns[3].click();
  assert.deepEqual(removed, ['img1']);
});

test('splitMediaSegments groups inline [[file:id|name]] batches with interleaved captions and keeps leftovers', async () => {
  const { splitMediaSegments } = await import('../src/renderer/js/artifact-cards.js');
  const arts = [
    { id: 'f1', kind: 'image', name: 'one.jpg' },
    { id: 'f2', kind: 'image', name: 'two.jpg' },
    { id: 'f3', kind: 'image', name: 'three.jpg' },
    { id: 'f4', kind: 'video', name: 'extra.mp4' },
  ];
  const text = 'Первый пост:\n[[file:f1|one.jpg]] [[file:f2|two.jpg]]\nИ ещё одна фотка ко второму посту:\n[[file:f3|three.jpg]]\nИтого всё.';
  const { segments, remainingArtifacts } = splitMediaSegments(text, arts);
  assert.equal(segments.length, 5);
  assert.deepEqual(segments[0], { type: 'text', text: 'Первый пост:' });
  assert.equal(segments[1].type, 'media');
  assert.deepEqual(segments[1].items.map((a) => a.id), ['f1', 'f2']);
  assert.deepEqual(segments[2], { type: 'text', text: 'И ещё одна фотка ко второму посту:' });
  assert.equal(segments[3].type, 'media');
  assert.deepEqual(segments[3].items.map((a) => a.id), ['f3']);
  assert.deepEqual(segments[4], { type: 'text', text: 'Итого всё.' });
  assert.deepEqual(remainingArtifacts.map((a) => a.id), ['f4']);
});
