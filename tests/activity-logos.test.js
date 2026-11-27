'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { activityLogo } = require('../src/main/activity-logos');
const { ActivityJournal } = require('../src/main/activity-journal');
const manifest = require('../src/renderer/assets/logos/manifest.json');

test('program and connector calls use the same local mark', () => {
  assert.equal(activityLogo('freshrss'), 'freshrss');
  assert.equal(activityLogo('docker', { tool: 'docker_control', args: { stackId: 'srv-freshrss' } }), 'freshrss');
  assert.equal(activityLogo('docker', { tool: 'docker_control', args: { container: 'capri-wger-powersync' } }), 'powersync');
  assert.equal(activityLogo('comfyui', { tool: 'comfy_inpaint' }), 'comfyui');
  assert.equal(activityLogo('comfyui', { tool: 'lora_train' }), 'onetrainer');
  assert.equal(activityLogo('phone-control', { tool: 'phone_action', args: { moduleId: 'phone-twine' } }), 'twine');
  assert.equal(activityLogo('obsidian', { tool: 'connector_query' }), 'obsidian');
  assert.equal(activityLogo('ponytail'), undefined);
});

test('every bundled mark has a source, a license and a local file', () => {
  for (const [id, { source, license }] of Object.entries(manifest)) {
    assert.match(id, /^[a-z0-9_]+$/);
    assert.match(source, /^https:\/\//);
    assert.ok(license);
    const file = path.join(__dirname, '../src/renderer/assets/logos', `${id}.svg`);
    assert.ok(fs.statSync(file).isFile());
  }
});

test('the bridge preserves logo IDs and rejects unsafe values', () => {
  const j = new ActivityJournal();
  const id = 'turn-0123456789';
  j.add(id, 'valid', { kind: 'tool', logoId: 'docker' });
  j.add(id, 'invalid', { kind: 'tool', logoId: '../docker' });
  assert.deepEqual(j.read(id).entries.map((item) => item.logoId), ['docker', undefined]);
});
