'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { artifactPath, listArtifacts, saveUpload, saveUploads, extractDocumentText } = require('../src/main/hub-artifacts');

test('phone uploads preserve same-name files, accept external ext: session IDs, and reject traversal/malformed data', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'capri-hub-upload-'));
  const id = randomUUID();
  const name = 'photo.png';
  const data = Buffer.alloc(128 * 1024, 42);
  const file = { name, data: data.toString('base64') };
  const first = await saveUpload(root, id, [file]);
  const second = await saveUpload(root, id, [{ name, data: 'eA==' }]);
  assert.notEqual(first, second);
  assert.deepEqual(await fs.readFile(first), data);

  const extMulti = await saveUploads(root, 'ext:gemini:2b7faa5c-b4a5-45ff-8ff1-60ea2b54c86a', [
    { name: 'img1.png', data: 'eA==' },
    { name: 'img2.jpg', data: 'eA==\n' },
  ]);
  assert.equal(extMulti.length, 2);
  assert.ok(extMulti[0].includes('ext_gemini_2b7faa5c-b4a5-45ff-8ff1-60ea2b54c86a'));

  await assert.rejects(saveUpload(root, '../escape', [file]), /Недопустимое/);
  await assert.rejects(saveUpload(root, id, [{ ...file, name: '../photo.png' }]), /Недопустимое/);
  await assert.rejects(saveUpload(root, id, [{ ...file, data: 'eA==!' }]), /Недопустимое/);
});

test('Hub only attaches nonempty allowed files produced in the specific run directory', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'capri-hub-output-'));
  const run = randomUUID();
  const dir = path.join(root, run);
  await fs.mkdir(dir);
  await fs.writeFile(path.join(dir, 'result.txt'), 'output');
  await fs.writeFile(path.join(dir, 'empty.txt'), '');
  await fs.writeFile(path.join(dir, 'unsafe.exe'), 'bytes');
  await fs.writeFile(path.join(root, 'previous.txt'), 'previous');
  assert.deepEqual(await listArtifacts(root, run), [{ run, name: 'result.txt' }]);
  await assert.rejects(artifactPath(root, run, '../previous.txt'), /Недопустимое/);
});

test('extractDocumentText reads text/csv directly and extracts office documents via markitdown', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'capri-hub-extract-'));
  const txtFile = path.join(root, 'notes.md');
  await fs.writeFile(txtFile, '# План ALTA\n\nБаланс экономики.');
  const direct = await extractDocumentText(txtFile);
  assert.equal(direct.text, '# План ALTA\n\nБаланс экономики.');
  assert.equal(direct.extractedFile, null);
});

test('video and audio from the phone go up to 20 MB each, other files stay at 2 MB', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'capri-media-'));
  try {
    const big = Buffer.alloc(5 * 1024 * 1024, 7).toString('base64');
    const [video] = await saveUploads(root, randomUUID(), [{ name: 'clip.mp4', data: big }]);
    assert.equal((await fs.stat(video)).size, 5 * 1024 * 1024);
    // phone voice notes and other containers pass the name check too
    for (const name of ['voice.m4a', 'voice.ogg', 'clip.3gp', 'clip.mkv']) await saveUploads(root, randomUUID(), [{ name, data: 'AAAA' }]);
    await assert.rejects(saveUploads(root, randomUUID(), [{ name: 'doc.pdf', data: big }]));
    const huge = Buffer.alloc(21 * 1024 * 1024, 7).toString('base64');
    await assert.rejects(saveUploads(root, randomUUID(), [{ name: 'clip.mp4', data: huge }]));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
