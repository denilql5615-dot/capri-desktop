'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { chatId, parseClaudeWebUsageText, readUsageIn, askIn } = require('../src/main/claude-web');

test('chatId extracts UUIDs from claude.ai chat paths', () => {
  assert.equal(chatId('https://claude.ai/chat/12345678-1234-5678-9abc-def012345678'), '12345678-1234-5678-9abc-def012345678');
  assert.equal(chatId('https://claude.ai/new'), null);
});

test('parseClaudeWebUsageText parses claude.ai usage text into 5h and week windows', () => {
  const now = new Date(2026, 10, 29, 12, 0);
  const windows = parseClaudeWebUsageText([
    'Current session',
    '24% used',
    'Resets 5:00pm',
    'Weekly limits',
    '60% used',
    'Resets Dec 3, 1:00am',
  ].join('\n'), now);
  assert.equal(windows.length, 2);
  assert.equal(windows[0].minutes, 300);
  assert.equal(windows[0].remaining, 76);
  assert.equal(windows[1].minutes, 10080);
  assert.equal(windows[1].remaining, 40);
});

test('readUsageIn uses claude.ai organizations usage API and returns [] when signed out', async () => {
  const fakePage = {
    url: () => 'https://claude.ai/new',
    goto: async () => {},
    evaluate: async () => ({
      five_hour: { utilization: 10, resets_at: '2026-11-29T18:00:00.000Z' },
      seven_day: { utilization: 40, resets_at: '2026-12-03T18:00:00.000Z' },
    }),
  };
  const windows = await readUsageIn(fakePage);
  assert.equal(windows.length, 2);
  assert.equal(windows[0].remaining, 90);
  assert.equal(windows[1].remaining, 60);

  const signedOutPage = {
    url: () => 'https://claude.ai/login',
    goto: async () => {},
    evaluate: async () => null,
  };
  assert.deepEqual(await readUsageIn(signedOutPage), []);
});

test('askIn rejects cleanly when claude.ai requires login', async () => {
  const page = {
    goto: async () => {},
    evaluate: async () => ({ href: '/login', title: 'Sign in - Claude', hasComposer: false }),
  };
  await assert.rejects(() => askIn(page, 'привет', { pollMs: 10 }), /не выполнен вход на claude\.ai/);
});
