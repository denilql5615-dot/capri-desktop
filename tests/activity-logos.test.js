'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { activityLogo } = require('../src/main/activity-logos');
const { ActivityJournal } = require('../src/main/activity-journal');
const { CURATED_CONNECTORS } = require('../src/main/connectors-engine');
const { PC_STACKS, LENOVO_STACKS, NOMAD_PACK_SUBITEMS } = require('../src/main/docker-engine');
const { PC_TOOLS_CATALOG, LENOVO_BRIDGES_CATALOG } = require('../src/main/pc-tools-engine');
const { PHONE_MODULES_CATALOG } = require('../src/main/phone-control-engine');
const manifest = require('../src/renderer/assets/logos/manifest.json');

test('program and connector calls use the same local mark', () => {
  assert.equal(activityLogo('freshrss'), 'freshrss');
  assert.equal(activityLogo('docker', { tool: 'docker_control', args: { stackId: 'srv-freshrss' } }), 'freshrss');
  assert.equal(activityLogo('docker', { tool: 'docker_control', args: { container: 'capri-wger-powersync' } }), 'powersync');
  assert.equal(activityLogo('docker', { tool: 'docker_control', args: { container: 'capri-stack-fmd-server-1' } }), 'findmydevice');
  assert.equal(activityLogo('docker', { tool: 'docker_control', args: { container: 'aperisolve-web' } }), 'aperisolve');
  assert.equal(activityLogo('comfyui', { tool: 'comfy_inpaint' }), 'comfyui');
  assert.equal(activityLogo('comfyui', { tool: 'lora_train' }), 'onetrainer');
  assert.equal(activityLogo('phone-control', { tool: 'phone_action', args: { moduleId: 'phone-twine' } }), 'twine');
  assert.equal(activityLogo('obsidian', { tool: 'connector_query' }), 'obsidian');
  assert.equal(activityLogo('ahmia'), 'ahmia');
  assert.equal(activityLogo('yt-dlp'), 'ytdlp');
  assert.equal(activityLogo('tool-agent-desktop'), 'agentdesktop');
  assert.equal(activityLogo('health-connect'), 'healthconnect');
  assert.equal(activityLogo('phone-fmd'), 'findmydevice');
  assert.equal(activityLogo('ponytail'), undefined);
});

test('all connectors, stacks, bridges, phone modules and PC tools resolve to valid manifest logos', () => {
  for (const c of CURATED_CONNECTORS) {
    const id = activityLogo(c.id, { tool: 'connector_query' });
    assert.ok(id && manifest[id], `missing logo for connector ${c.id}`);
  }
  for (const stack of [...PC_STACKS, ...LENOVO_STACKS]) {
    const stackLogo = activityLogo('docker', { tool: 'docker_control', args: { stackId: stack.id } });
    assert.ok(stackLogo && manifest[stackLogo], `missing logo for stack ${stack.id}`);
  }
  for (const sub of NOMAD_PACK_SUBITEMS) {
    const id = activityLogo('docker', { tool: 'docker_control', args: { container: sub.id } });
    assert.ok(id && manifest[id], `missing logo for nomad subitem ${sub.id}`);
  }
  for (const tool of [...PC_TOOLS_CATALOG, ...LENOVO_BRIDGES_CATALOG]) {
    const id = activityLogo(tool.id);
    assert.ok(id && manifest[id], `missing logo for PC tool ${tool.id}`);
  }
  for (const mod of PHONE_MODULES_CATALOG) {
    const id = activityLogo('phone-control', { tool: 'phone_action', args: { moduleId: mod.id } });
    assert.ok(id && manifest[id], `missing logo for phone module ${mod.id}`);
  }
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
