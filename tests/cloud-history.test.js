'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { CloudHistoryIndex, formatSessionExport, normalizeExternalModel } = require('../src/main/cloud-history');
const { AgentSessions } = require('../src/main/agent-sessions');
const chatLog = require('../src/main/chats');
const phone = require('../src/main/phone');

function withTmp(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capri-cloud-hist-'));
  return Promise.resolve().then(() => fn(dir)).finally(() => fs.rmSync(dir, { recursive: true, force: true }));
}

test('CloudHistoryIndex filters genesis-src sessions for Claude, Codex, and Antigravity and expands transcript_full', async () => {
  await withTmp((root) => {
    const claudeProj = path.join(root, 'claude-projects');
    const claudeGenesis = path.join(claudeProj, 'D--Capri-genesis-src');
    const claudeSub = path.join(claudeGenesis, 'abc', 'subagents');
    const claudeOther = path.join(claudeProj, 'C--Other-repo');
    fs.mkdirSync(claudeSub, { recursive: true });
    fs.mkdirSync(claudeOther, { recursive: true });

    fs.writeFileSync(path.join(claudeGenesis, 'sess-1.jsonl'), [
      JSON.stringify({ type: 'user', timestamp: '2026-11-28T10:00:00Z', cwd: 'D:\\Capri\\genesis-src', message: { role: 'user', content: 'Проверь маршрутизатор GENESIS' } }),
      JSON.stringify({ type: 'assistant', timestamp: '2026-11-28T10:00:10Z', message: { role: 'assistant', model: 'claude-sonnet-5-5', content: [{ type: 'thinking', thinking: 'hmm' }, { type: 'text', text: 'Проверил маршрутизатор.' }] } }),
    ].join('\n'));
    fs.writeFileSync(path.join(claudeSub, 'sub.jsonl'), JSON.stringify({ type: 'user', message: { role: 'user', content: 'subagent noise' } }));
    fs.writeFileSync(path.join(claudeOther, 'other.jsonl'), JSON.stringify({ type: 'user', message: { role: 'user', content: 'unrelated' } }));

    const codexSess = path.join(root, 'codex-sessions', '2026', '11', '28');
    fs.mkdirSync(codexSess, { recursive: true });
    fs.writeFileSync(path.join(codexSess, 'rollout-1.jsonl'), [
      JSON.stringify({ timestamp: '2026-11-28T11:00:00Z', type: 'session_meta', payload: { id: 'codex-1', cwd: 'D:\\Capri\\genesis-src' } }),
      JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-6.2-sol' } }),
      JSON.stringify({ timestamp: '2026-11-28T11:00:01Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context><cwd>D:\\Capri\\genesis-src</cwd></environment_context>\nСобери план релиза' }] } }),
      JSON.stringify({ timestamp: '2026-11-28T11:00:05Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'План готов.' }] } }),
    ].join('\n'));
    fs.writeFileSync(path.join(codexSess, 'rollout-other.jsonl'), [
      JSON.stringify({ timestamp: '2026-11-28T11:10:00Z', type: 'session_meta', payload: { id: 'codex-2', cwd: 'C:\\Temp\\random' } }),
      JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Other task' }] } }),
    ].join('\n'));

    const agyGenLogs = path.join(root, 'agy-brain', 'brain-gen', '.system_generated', 'logs');
    const agyOtherLogs = path.join(root, 'agy-brain', 'brain-other', '.system_generated', 'logs');
    fs.mkdirSync(agyGenLogs, { recursive: true });
    fs.mkdirSync(agyOtherLogs, { recursive: true });
    fs.writeFileSync(path.join(agyGenLogs, 'transcript.jsonl'), [
      JSON.stringify({ type: 'USER_INPUT', created_at: '2026-11-28T12:00:00Z', content: '<USER_REQUEST>\nОткрой D:\\Capri\\genesis-src\n</USER_REQUEST>' }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: '2026-11-28T12:00:08Z', model: 'gemini-4-argon', content: 'Сокращённый ответ...', truncated_fields: ['content'] }),
    ].join('\n'));
    fs.writeFileSync(path.join(agyGenLogs, 'transcript_full.jsonl'), [
      JSON.stringify({ type: 'USER_INPUT', created_at: '2026-11-28T12:00:00Z', content: '<USER_REQUEST>\nОткрой D:\\Capri\\genesis-src\n</USER_REQUEST>' }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: '2026-11-28T12:00:08Z', model: 'gemini-4-argon', content: 'Полный ответ Antigravity из transcript_full.' }),
    ].join('\n'));
    fs.writeFileSync(path.join(agyOtherLogs, 'transcript.jsonl'), JSON.stringify({ type: 'USER_INPUT', content: 'Просто привет без проекта' }));

    const idx = new CloudHistoryIndex({
      claudeProjectsRoot: claudeProj,
      codexRoots: [path.join(root, 'codex-sessions')],
      agyBrainRoot: path.join(root, 'agy-brain'),
    });

    const summaries = idx.listSummaries();
    assert.equal(summaries.length, 3);
    assert.deepEqual(summaries.map((s) => s.agent).sort(), ['claude', 'codex', 'gemini']);

    const claudeS = summaries.find((s) => s.agent === 'claude');
    assert.equal(claudeS.title, 'Проверь маршрутизатор GENESIS');
    assert.equal(claudeS.model, 'claude-sonnet-5-5');
    assert.equal(idx.readMessages(claudeS.id).length, 2);

    const codexS = summaries.find((s) => s.agent === 'codex');
    assert.equal(codexS.title, 'Собери план релиза');
    assert.equal(codexS.model, 'gpt-6.2-sol');

    const agyS = summaries.find((s) => s.agent === 'gemini');
    const agyMsgs = idx.readMessages(agyS.id);
    assert.equal(agyMsgs[0].content, 'Открой D:\\Capri\\genesis-src');
    assert.equal(agyMsgs[1].content, 'Полный ответ Antigravity из transcript_full.');

    const md = formatSessionExport(agyS, agyMsgs, 'md');
    assert.equal(md.ok, true);
    assert.match(md.filename, /\.md$/);
    assert.match(md.content, /Полный ответ Antigravity из transcript_full\./);

    const json = formatSessionExport(codexS, idx.readMessages(codexS.id), 'json');
    assert.equal(json.ok, true);
    assert.match(json.filename, /\.json$/);
    assert.equal(JSON.parse(json.content).messages.length, 2);
  });
});

test('AgentSessions.recordTurn groups Altair cloud exchanges and chats.js keeps agent log separate from live PC chat', async () => {
  await withTmp((root) => {
    const sessFile = path.join(root, 'agent-sessions.json');
    const mgr = new AgentSessions(sessFile, async () => 'ok', () => {});
    const id1 = mgr.recordTurn({
      agent: 'gemini-web',
      model: 'gemini-web-neon',
      prompt: 'Первый вопрос',
      answer: 'Первый ответ',
      webChatId: 'webchat-abc',
      source: 'altair',
    });
    const id2 = mgr.recordTurn({
      agent: 'gemini-web',
      model: 'gemini-web-neon',
      prompt: 'Второй вопрос',
      answer: 'Второй ответ',
      webChatId: 'webchat-abc',
      source: 'altair',
    });
    assert.equal(id1, id2);
    assert.equal(mgr.history(id1).length, 4);

    // Deduplicate identical consecutive pair
    mgr.recordTurn({
      agent: 'gemini-web',
      model: 'gemini-web-neon',
      prompt: 'Второй вопрос',
      answer: 'Второй ответ',
      webChatId: 'webchat-abc',
    });
    assert.equal(mgr.history(id1).length, 4);

    let store = { chats: [] };
    store = chatLog.add(store, { role: 'user', content: 'Мой личный чат' }, 1000);
    store = chatLog.add(store, { role: 'user', content: '[Web Gemini] Первый вопрос', via: 'agent' }, 2000);
    store = chatLog.add(store, { role: 'assistant', content: 'Первый ответ', via: 'agent' }, 2001);
    const listed = chatLog.list(store, 2500);
    assert.equal(listed.chats.length, 2);
    assert.notEqual(listed.current, listed.chats[0].id);
  });
});

test('phone.js bridge exposes showNsfw control and /agents/export endpoint', async () => {
  let showNsfw = false;
  const bridge = new phone.PhoneBridge({
    token: () => 'tok',
    control: () => ({ router: true, worker: 'claude', voice: true, showNsfw }),
    applyControl: (patch) => {
      if (typeof patch.showNsfw === 'boolean') showNsfw = patch.showNsfw;
      return { router: true, worker: 'claude', voice: true, showNsfw };
    },
    agentExport: async ({ id, format }) => (id === 's-1'
      ? { ok: true, format, filename: `export.${format}`, content: 'hello export', count: 1 }
      : null),
  });
  const port = await bridge.start(0, '127.0.0.1');
  const base = `http://127.0.0.1:${port}`;
  const headers = { 'x-capri-token': 'tok', 'content-type': 'application/json' };
  try {
    const ping1 = await (await fetch(`${base}/ping`, { headers })).json();
    assert.equal(ping1.showNsfw, false);

    const ctrlRes = await (await fetch(`${base}/control`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ showNsfw: true }),
    })).json();
    assert.equal(ctrlRes.showNsfw, true);

    const ping2 = await (await fetch(`${base}/ping`, { headers })).json();
    assert.equal(ping2.showNsfw, true);

    const expRes = await fetch(`${base}/agents/export?id=s-1&format=md`, { headers });
    assert.equal(expRes.status, 200);
    assert.equal((await expRes.json()).content, 'hello export');

    const missRes = await fetch(`${base}/agents/export?id=nope&format=md`, { headers });
    assert.equal(missRes.status, 404);
  } finally {
    bridge.stop();
  }
});

test('AgentSessions.adoptExternal preserves ext ID and normalizeExternalModel maps IDE/CLI model names', async () => {
  await withTmp((root) => {
    const sessFile = path.join(root, 'agent-sessions.json');
    const mgr = new AgentSessions(sessFile, async () => 'ok', () => {});
    assert.equal(normalizeExternalModel('claude', 'claude-sonnet-5-5'), 'sonnet');
    assert.equal(normalizeExternalModel('claude', 'claude-opus-5-5'), 'opus');
    assert.equal(normalizeExternalModel('codex', 'codex'), 'gpt-6.2-sol');
    assert.equal(normalizeExternalModel('gemini', 'gemini-4'), 'gemini-4-hydrogen-high');

    const extId = 'ext:gemini:brain-123';
    mgr.adoptExternal({
      id: extId,
      agent: 'gemini',
      model: 'gemini-4-hydrogen-high',
      title: 'Чат genesis-src',
      messages: [
        { role: 'user', content: 'Первый запрос из IDE', at: 1000 },
        { role: 'assistant', content: 'Ответ из IDE', at: 2000 },
      ],
    });
    const adopted = mgr.sessions.find((s) => s.id === extId);
    assert.ok(adopted);
    assert.equal(adopted.external, true);
    assert.equal(adopted.messages.length, 2);
  });
});

test('hasExplicitTorCommand allows technical Tor/onion discussions while blocking explicit Tor/onion commands', () => {
  const tor = require('../src/main/tor');
  const { hasExplicitTorCommand } = require('../src/main/tor-guard');
  const { contextMentionsTor } = require('../src/main/brain/shadow-hook');
  const explicitTor = { ...tor, wantsTor: (t) => hasExplicitTorCommand(t, tor) };

  assert.equal(contextMentionsTor([
    { role: 'user', content: 'карантин из-за упоминаний тора и ониона' },
    { role: 'assistant', content: 'отладка порта с Tor и через тор-мост работает' },
  ], explicitTor), false);
  assert.equal(contextMentionsTor([{ role: 'user', content: 'найди через тор новости' }], explicitTor), true);
  assert.equal(contextMentionsTor([{ role: 'user', content: 'открой http://juhanurmihxlp77nkq76byazcldy2hlmovfu2epvl5ankdibsot4csyd.onion' }], explicitTor), true);
  assert.equal(contextMentionsTor([{ role: 'user', content: 'поищи в даркнете' }], explicitTor), true);
});
