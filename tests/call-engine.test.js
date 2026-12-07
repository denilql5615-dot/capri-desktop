'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const voiceStream = require('../src/main/voice/stream');
const { CallEngine, classifyTurnVisibility, MAX_FRAMES } = require('../src/main/call-engine');
const { PhoneBridge } = require('../src/main/phone');
const { registerArtifact } = require('../src/main/artifacts');

test('createSentenceSplitter: keeps normal replies whole (<=360 chars), splits long text cleanly without breaking decimals or code', () => {
  // Default mode: a normal 2-sentence call reply stays ONE whole smooth clip (zero choppy pauses)
  const spWhole = voiceStream.createSentenceSplitter();
  const wholeOut = [
    ...spWhole.push('Привет, всё отлично работает! '),
    ...spWhole.push('Отвечаю целиком, без рваных пауз между предложениями.'),
    ...spWhole.flush(),
  ];
  assert.strictEqual(wholeOut.length, 1);

  // Long text / custom threshold: preserves decimals/abbreviations and skips code fences
  const sp = voiceStream.createSentenceSplitter({ minFirstChars: 12, firstMaxChars: 90, minChars: 24, maxChars: 180 });
  const out = [];
  const pieces = [
    'Привет, сейчас всё проверю! ',
    'Версия 0.1.127 и т.д. работает на сервере .107 ровно при 3.14 ГГц. ',
    '```js\nconsole.log("do not read code");\n``` ',
    'А вот это второе предложение уже без кода.',
  ];
  for (const p of pieces) out.push(...sp.push(p));
  out.push(...sp.flush());

  assert.strictEqual(out.length, 3);
  assert.strictEqual(out[0], 'Привет, сейчас всё проверю!');
  assert.ok(out[1].includes('0.1.127') && out[1].includes('3.14'), `kept decimals/abbrev: ${out[1]}`);
  assert.ok(!out.join(' ').includes('console.log'), 'code fence skipped');
  assert.ok(out[2].includes('второе предложение'));
});

test('createVoiceStream: strips leading [voice]/[react], keeps normal reply in 1 smooth clip, attaches reaction once on long split, supports barge-in abort', async () => {
  const textOut = [];
  const synthCalls = [];
  const chunks = [];

  const stream = voiceStream.createVoiceStream({
    onTextDelta: (d) => textOut.push(d),
    synthSentence: async (sentence, opts) => {
      synthCalls.push({ sentence, preset: opts.preset, reaction: opts.reaction });
      return Buffer.from(`MP3:${sentence}`);
    },
    onChunk: (c) => chunks.push(c),
  });

  for (const d of ['[voi', 'ce:smirk] [re', 'act:sigh_breath] ', 'Ну что, погнали проверять! ', 'Второе предложение идёт следом.']) {
    stream.pushDelta(d);
  }
  const summary = await stream.finish();

  assert.strictEqual(summary.aborted, false);
  assert.strictEqual(summary.preset, 'smirk');
  assert.strictEqual(summary.reaction, 'sigh_breath');
  assert.strictEqual(textOut.join(''), 'Ну что, погнали проверять! Второе предложение идёт следом.');
  assert.ok(!textOut.join('').includes('[voice'), 'no tag leaked to text stream');
  assert.strictEqual(synthCalls.length, 1, 'normal reply synthesized as one continuous smooth clip');
  assert.strictEqual(synthCalls[0].preset, 'smirk');
  assert.strictEqual(synthCalls[0].reaction, 'sigh_breath');
  assert.strictEqual(chunks.length, 1);

  // Barge-in abort cancels queued synthesis cleanly
  const abortedChunks = [];
  const s2 = voiceStream.createVoiceStream({
    synthSentence: async (sentence, opts) => {
      await new Promise((r) => setTimeout(r, 40));
      opts.signal?.throwIfAborted();
      return Buffer.from(`MP3:${sentence}`);
    },
    onChunk: (c) => abortedChunks.push(c),
  });
  s2.pushDelta('Первое предложение для отмены! Второе не должно дойти.');
  s2.abort();
  const res2 = await s2.finish();
  assert.strictEqual(res2.aborted, true);
  assert.strictEqual(abortedChunks.length, 0);
});

test('CallEngine: rolling 8-frame ring buffer, dedup, visibility filter, and strict privacy persistence', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'capri-call-test-'));
  const artDir = path.join(tmpDir, 'artifacts');
  const obsDir = path.join(tmpDir, 'obsidian');
  const vaultCalls = [];

  try {
    const engine = new CallEngine({
      artifactsDir: artDir,
      registerArtifact,
      notesDir: obsDir,
      savePrivateVault: async (payload) => {
        vaultCalls.push(payload);
        return `vault://${payload.branch}/${payload.callId}.age`;
      },
    });

    // 1. General call: ring buffer caps at 8, dedups consecutive identical frames
    const started = engine.start({ chatId: 'chat-1', mode: 'chat', model: 'auto' });
    assert.ok(started.ok && started.callId.startsWith('call-'));
    assert.strictEqual(started.branch, 'general');

    const b64 = (n) => Buffer.from(`frame-payload-${n}`).toString('base64');
    assert.strictEqual(engine.pushFrame(started.callId, { dataBase64: b64(1) }).deduplicated, false);
    assert.strictEqual(engine.pushFrame(started.callId, { dataBase64: b64(1) }).deduplicated, true);
    for (let i = 2; i <= 12; i++) engine.pushFrame(started.callId, { dataBase64: b64(i) });
    assert.strictEqual(engine.get(started.callId).frames.length, MAX_FRAMES);

    assert.strictEqual(engine.selectFramesForTurn(started.callId, { userText: 'Что на экране?' }).length, 1);
    assert.strictEqual(engine.selectFramesForTurn(started.callId, { userText: 'Проследи динамику по шагам' }).length, 4);

    // Banter -> showInChat: false; Tool turn -> showInChat: true
    const t1 = engine.recordTurn(started.callId, { userText: 'Привет', assistantText: 'Привет!', model: 'inkling', preset: 'warm' });
    assert.strictEqual(t1.showInChat, false);
    const t2 = engine.recordTurn(started.callId, { userText: 'Проверь git', assistantText: 'Ветка чистая.', model: 'inkling', tools: ['run_command'] });
    assert.strictEqual(t2.showInChat, true);
    assert.strictEqual(classifyTurnVisibility({ tools: [] }), false);
    assert.strictEqual(classifyTurnVisibility({ isAgent: true }), true);

    const ended = await engine.end(started.callId);
    assert.strictEqual(ended.ok, true);
    assert.ok(ended.artifact && ended.artifact.url.startsWith('/files/'), 'chat artifact card created');
    assert.ok(ended.obsidianPath && fs.existsSync(ended.obsidianPath), 'Obsidian duplicate saved');
    assert.ok(ended.obsidianPath.includes(path.join('Сырьё', 'Чаты', 'Звонки')));
    assert.strictEqual(vaultCalls.length, 0);

    // 2. Private call: encrypted Vault ONLY — never plain artifacts or Obsidian
    const priv = engine.start({ chatId: 'priv-1', mode: 'private', privateMode: true });
    engine.recordTurn(priv.callId, { userText: 'Секрет', assistantText: 'Поняла.', model: 'inkling' });
    const privEnd = await engine.end(priv.callId);
    assert.strictEqual(privEnd.artifact, null);
    assert.strictEqual(privEnd.obsidianPath, null);
    assert.strictEqual(vaultCalls.length, 1);
    assert.strictEqual(vaultCalls[0].branch, 'private');

    // 3. Ephemeral call: writes NOTHING to disk
    const eph = engine.start({ chatId: 'eph-1', ephemeral: true });
    engine.recordTurn(eph.callId, { userText: 'Тест', assistantText: 'Ок.', model: 'inkling' });
    const ephEnd = await engine.end(eph.callId);
    assert.strictEqual(ephEnd.artifact, null);
    assert.strictEqual(ephEnd.obsidianPath, null);
    assert.strictEqual(ephEnd.vaultFile, null);
    assert.strictEqual(vaultCalls.length, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('PhoneBridge /call/* HTTP + SSE: streaming sentence audio, harness showInChat, cloud block in private', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'capri-call-bridge-'));
  let bridge;
  try {
    const token = 'test-call-token-12345';
    bridge = new PhoneBridge({
      token: () => token,
      persona: () => 'Ты Альта.',
      artifactsDir: path.join(tmpDir, 'art'),
      notesDir: path.join(tmpDir, 'obs'),
      synthCallSentence: async (sentence, opts) => Buffer.from(`FAKE_MP3_${opts.preset}_${sentence.length}`),
      chat: async (messages, _signal, opts) => {
        const last = messages[messages.length - 1]?.content || '';
        if (last.includes('инструмент')) {
          opts.onActivity?.({ kind: 'tool', tool: 'web_search', label: 'Поиск' });
          const text = '[voice:pride] Нашла ответ через поиск! Вот итог.';
          opts.onDelta?.(text);
          return { text, brain: 'inkling', model: 'inkling' };
        }
        const parts = ['[voice:smirk] ', 'Первое предложение готово! ', 'А вот и второе следом.'];
        for (const p of parts) opts.onDelta?.(p);
        return { text: parts.join(''), brain: 'inkling', model: 'inkling' };
      },
    });
    const port = await bridge.start(0);
    const base = `http://127.0.0.1:${port}`;
    const hdr = { 'x-capri-token': token, 'content-type': 'application/json' };

    // 1. Start call
    const sRes = await fetch(`${base}/call/start`, { method: 'POST', headers: hdr, body: JSON.stringify({ chatId: 'c1', mode: 'chat' }) });
    const started = await sRes.json();
    assert.strictEqual(sRes.status, 200);
    assert.ok(started.callId);

    // 2. Push frame
    const fRes = await fetch(`${base}/call/frame`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({ callId: started.callId, dataBase64: Buffer.from('jpgdata').toString('base64'), source: 'camera' }),
    });
    assert.strictEqual((await fRes.json()).count, 1);

    // 3. SSE turn (banter -> showInChat: false, 2 audio chunks streamed)
    const tRes = await fetch(`${base}/call/turn`, {
      method: 'POST',
      headers: { ...hdr, accept: 'text/event-stream' },
      body: JSON.stringify({ callId: started.callId, text: 'Как дела?', stream: true }),
    });
    assert.strictEqual(tRes.status, 200);
    const sseText = await tRes.text();
    const events = sseText.trim().split('\n\n').map((blk) => {
      const ev = /^event:\s*(.+)$/m.exec(blk)?.[1];
      const data = /^data:\s*(.+)$/m.exec(blk)?.[1];
      return ev ? { ev, data: JSON.parse(data) } : null;
    }).filter(Boolean);

    const audioEvs = events.filter((e) => e.ev === 'audio');
    const doneEv = events.find((e) => e.ev === 'done');
    assert.strictEqual(audioEvs.length, 1, 'normal reply stays one smooth continuous MP3 clip');
    assert.strictEqual(audioEvs[0].data.preset, 'smirk');
    assert.ok(doneEv && doneEv.data.showInChat === false, 'banter stays out of main chat');
    assert.ok(!doneEv.data.reply.includes('[voice:'), 'tags stripped from reply');

    // Download first streamed MP3 chunk
    const mp3Res = await fetch(`${base}${audioEvs[0].data.url}`, { headers: { 'x-capri-token': token } });
    assert.strictEqual(mp3Res.status, 200);
    assert.strictEqual(mp3Res.headers.get('content-type'), 'audio/mpeg');

    // 4. Tool turn -> showInChat: true
    const t2Res = await fetch(`${base}/call/turn`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({ callId: started.callId, text: 'Запусти инструмент' }),
    });
    const t2 = await t2Res.json();
    assert.strictEqual(t2.showInChat, true);
    assert.deepStrictEqual(t2.tools, ['web_search']);

    // 5. End call -> .md artifact card + Obsidian copy
    const eRes = await fetch(`${base}/call/end`, { method: 'POST', headers: hdr, body: JSON.stringify({ callId: started.callId }) });
    const ended = await eRes.json();
    assert.strictEqual(ended.ok, true);
    assert.ok(ended.artifact && ended.artifact.name.endsWith('.md'));
    assert.ok(ended.obsidianPath && fs.existsSync(ended.obsidianPath));

    // 6. Private call blocks switching to cloud model (403)
    const pStart = await (await fetch(`${base}/call/start`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({ chatId: 'p1', mode: 'private', privateMode: true }),
    })).json();
    const pCtrl = await fetch(`${base}/call/controls`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({ callId: pStart.callId, model: 'claude:sonnet' }),
    });
    assert.strictEqual(pCtrl.status, 403);
  } finally {
    await bridge?.stop?.();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Alchemical Orb catalog & Desktop Live Call UI / IPC contracts', async () => {
  const { pathToFileURL } = require('node:url');
  const orbMod = await import(pathToFileURL(path.resolve(__dirname, '../src/renderer/js/call-orb.js')).href);
  const { GLYPH_CATALOG, presetToGlyph } = orbMod;
  const voicePresets = require('../src/main/voice/presets');

  // Every glyph has exact 48-point unified topology for glitch-free morphing
  assert.strictEqual(Object.keys(GLYPH_CATALOG).length, 10);
  for (const [id, g] of Object.entries(GLYPH_CATALOG)) {
    assert.strictEqual(g.primary.length, 48, `${id} primary 48 pts`);
    assert.strictEqual(g.secondary.length, 48, `${id} secondary 48 pts`);
    assert.strictEqual(g.lines.length, 3, `${id} 3 accent segments`);
    assert.strictEqual(g.colors.length, 3, `${id} 3 gradient colors`);
  }

  // Every single one of the 30 Samantha presets resolves to a valid alchemical glyph
  for (const presetId of Object.keys(voicePresets.PRESETS)) {
    const glyph = presetToGlyph(presetId, 'speaking');
    assert.ok(GLYPH_CATALOG[glyph], `preset ${presetId} -> glyph ${glyph}`);
  }
  assert.strictEqual(presetToGlyph('neutral', 'tool'), 'tool');
  assert.strictEqual(presetToGlyph('neutral', 'thinking'), 'stone');
  assert.strictEqual(presetToGlyph('desire', 'speaking'), 'desire');
  assert.strictEqual(presetToGlyph('smirk', 'speaking'), 'mercury');
  assert.strictEqual(presetToGlyph('angry', 'speaking'), 'sulfur');

  // Desktop HTML & Preload IPC contract check
  const chatsHtml = fs.readFileSync(path.resolve(__dirname, '../src/renderer/chats.html'), 'utf8');
  for (const sel of ['call-ui.css', 'call-card', 'call-card__orb', 'call-trigger-btn', 'call-screen-btn', 'call-picker-backdrop', 'call-speed-stop']) {
    assert.ok(chatsHtml.includes(sel), `chats.html includes ${sel}`);
  }
  const pillHtml = fs.readFileSync(path.resolve(__dirname, '../src/renderer/call-pill.html'), 'utf8');
  assert.ok(pillHtml.includes('pill-orb') && pillHtml.includes('call-pill.js'));

  const preloadSrc = fs.readFileSync(path.resolve(__dirname, '../src/preload.js'), 'utf8');
  for (const fn of ['callStart:', 'callTurn:', 'callCaptureSource:', 'callPillSync:', 'onCallEvent:', 'onCallPillState:']) {
    assert.ok(preloadSrc.includes(fn), `preload exposes ${fn}`);
  }

  // In-process runCallTurn path (used by Desktop IPC)
  const bridge = new PhoneBridge({
    token: () => 'tok',
    persona: () => 'Ты Альта.',
    synthCallSentence: async (s, opts) => Buffer.from(`MP3_${opts.preset}_${s.length}`),
    chat: async (_m, _s, opts) => {
      const txt = '[voice:warm] Привет! Всё работает плавно.';
      opts.onDelta?.(txt);
      return { text: txt, brain: 'inkling', model: 'inkling' };
    },
  });
  const started = bridge.callEngine.start({ chatId: 'ipc-1', mode: 'chat' });
  const events = [];
  const res = await bridge.runCallTurn(
    { callId: started.callId, text: 'Проверка IPC' },
    { onEvent: (ev) => events.push(ev) },
  );
  assert.strictEqual(res.ok, true);
  assert.strictEqual(res.preset, 'warm');
  assert.ok(events.some((e) => e.type === 'audio' && e.bytes?.length > 0), 'audio bytes streamed over IPC');
  assert.ok(events.some((e) => e.type === 'done'));
});

test('CallEngine crash-safe autosave on recordTurn & sync reload finalization (Ctrl+R / abnormal close)', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'capri-call-autosave-'));
  const artDir = path.join(tmp, 'artifacts');
  const notesDir = path.join(tmp, 'obsidian');
  let regCount = 0;
  let checkpointCalls = 0;
  let vaultCalls = 0;

  try {
    const engine = new CallEngine({
      artifactsDir: artDir,
      notesDir,
      registerArtifact: (p, meta) => {
        regCount += 1;
        return { id: `art-${regCount}`, name: meta.name, path: p };
      },
      savePrivateVault: ({ branch, title }) => {
        vaultCalls += 1;
        return { file: `${branch}/${title}.md.enc` };
      },
      onGeneralCheckpoint: () => { checkpointCalls += 1; },
    });

    // 1. General desktop call: recordTurn immediately persists .md to artifacts + Obsidian without calling end()
    const dCall = engine.start({ chatId: 'c-desk', mode: 'chat', source: 'desktop' });
    const pCall = engine.start({ chatId: 'c-phone', mode: 'chat', source: 'phone' });
    engine.recordTurn(dCall.callId, { userText: 'Первая реплика', assistantText: 'Ответ один', model: 'inkling' });
    const s = engine.get(dCall.callId);
    assert.strictEqual(checkpointCalls, 1);
    assert.strictEqual(regCount, 1, 'artifact registered once on first turn');
    assert.ok(s.obsidianPath && fs.existsSync(s.obsidianPath), 'Obsidian .md exists right after turn 1');
    const md1 = fs.readFileSync(s.obsidianPath, 'utf8');
    assert.ok(md1.includes('Первая реплика') && md1.includes('Ответ один'));

    // Second turn overwrites same file, does not register duplicate artifact
    engine.recordTurn(dCall.callId, { userText: 'Вторая реплика', assistantText: 'Ответ два', model: 'inkling' });
    assert.strictEqual(checkpointCalls, 2);
    assert.strictEqual(regCount, 1, 'no duplicate artifact registration');
    const md2 = fs.readFileSync(s.obsidianPath, 'utf8');
    assert.ok(md2.includes('Первая реплика') && md2.includes('Вторая реплика'));
    const obsFiles = fs.readdirSync(path.join(notesDir, 'Сырьё', 'Чаты', 'Звонки'));
    assert.strictEqual(obsFiles.length, 1, 'exactly one transcript file in Obsidian');

    // 2. activeSessions filters by source, and endSync finalizes desktop call synchronously (Ctrl+R) without touching phone call
    assert.strictEqual(engine.activeSessions({ source: 'desktop' }).length, 1);
    assert.strictEqual(engine.activeSessions({ source: 'phone' }).length, 1);
    const endedSync = engine.endSync(dCall.callId);
    assert.strictEqual(endedSync.ok, true);
    assert.strictEqual(endedSync.alreadyEnded, undefined);
    assert.strictEqual(endedSync.turnsCount, 2);
    assert.strictEqual(engine.activeSessions({ source: 'desktop' }).length, 0);
    assert.strictEqual(engine.activeSessions({ source: 'phone' }).length, 1, 'phone call untouched by desktop reload');

    // Calling end() afterwards is idempotent
    const endedAgain = await engine.end(dCall.callId);
    assert.strictEqual(endedAgain.alreadyEnded, true);

    // 3. Private call: recordTurn MUST NOT write plain files or trigger checkpoint; endSync saves encrypted Vault once
    const priv = engine.start({ chatId: 'c-priv', mode: 'private', privateMode: true, source: 'desktop' });
    engine.recordTurn(priv.callId, { userText: 'Секрет', assistantText: 'Тайна', model: 'inkling' });
    assert.strictEqual(checkpointCalls, 2, 'private call does not trigger general checkpoint');
    assert.strictEqual(vaultCalls, 0, 'private call does not spam duplicate encrypted files per turn');
    assert.strictEqual(fs.readdirSync(path.join(notesDir, 'Сырьё', 'Чаты', 'Звонки')).length, 1, 'no plain leak');
    const privEnded = engine.endSync(priv.callId);
    assert.strictEqual(privEnded.ok, true);
    assert.strictEqual(vaultCalls, 1, 'private call saved to encrypted Vault on sync finalize');
    assert.ok(privEnded.vaultFile && privEnded.vaultFile.startsWith('private/'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
