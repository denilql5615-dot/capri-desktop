'use strict';

// Call latency over Tor (2026-12-21): every new connection from the phone is a new Tor stream
// (~3.5 s), a request on an open one ~0.4 s. The bridge keeps sockets open, prepares the ring's
// opening line before the answer, and can send audio inline instead of one GET per piece.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PhoneBridge } = require('../src/main/phone');
const { ringQueue } = require('../src/main/phone-ring');

const token = 'ring-fast-token-123456';
const hdr = { 'x-capri-token': token, 'content-type': 'application/json' };

function sse(text) {
  return text.trim().split('\n\n').map((blk) => {
    const ev = /^event:\s*(.+)$/m.exec(blk)?.[1];
    const data = /^data:\s*(.+)$/m.exec(blk)?.[1];
    return ev ? { ev, data: JSON.parse(data) } : null;
  }).filter(Boolean);
}

function makeBridge(extra = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'capri-ring-fast-'));
  const bridge = new PhoneBridge({
    token: () => token,
    persona: () => 'Ты Альта.',
    artifactsDir: path.join(tmp, 'art'),
    notesDir: path.join(tmp, 'obs'),
    synthCallSentence: async (s) => Buffer.from(`MP3_${s.length}`),
    chat: async (_m, _s, opts) => {
      const t = 'Слышу тебя хорошо. Отвечаю сразу.';
      opts.onDelta?.(t);
      return { text: t, brain: 'inkling', model: 'inkling' };
    },
    ...extra,
  });
  return { bridge, tmp };
}

test('idle phone sockets outlive a pause between call turns', async () => {
  const { bridge, tmp } = makeBridge();
  try {
    await bridge.start(0);
    assert.ok(bridge.server.keepAliveTimeout >= 60_000);
  } finally {
    bridge.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('/call/turn sends audio inline only when the phone asks for it', async () => {
  const { bridge, tmp } = makeBridge();
  try {
    const base = `http://127.0.0.1:${await bridge.start(0)}`;
    const started = await (await fetch(`${base}/call/start`, { method: 'POST', headers: hdr, body: JSON.stringify({ chatId: 'f1' }) })).json();
    const turn = async (inlineAudio) => sse(await (await fetch(`${base}/call/turn`, {
      method: 'POST', headers: { ...hdr, accept: 'text/event-stream' },
      body: JSON.stringify({ callId: started.callId, text: 'Алло', stream: true, inlineAudio }),
    })).text());

    const inline = (await turn(true)).filter((e) => e.ev === 'audio');
    assert.ok(inline.length >= 1);
    for (const a of inline) {
      assert.match(Buffer.from(a.data.b64, 'base64').toString(), /^MP3_\d+$/);
      assert.ok(a.data.url, 'URL stays for older phones');
    }
    const plain = (await turn(false)).filter((e) => e.ev === 'audio');
    assert.ok(plain.length >= 1);
    assert.ok(plain.every((a) => a.data.b64 === undefined));
    const done = (await turn(true)).find((e) => e.ev === 'done');
    assert.ok(!JSON.stringify(done.data).includes('"b64"'), 'final event does not repeat the audio');
  } finally {
    bridge.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('the ring opening line is synthesized when the phone gets the ring, once', async () => {
  let speaks = 0; let lastOpts = null;
  const { bridge, tmp } = makeBridge({ speak: async (text, opts) => { speaks++; lastOpts = opts; return Buffer.from(`GREET_${text.length}`); } });
  const ring = ringQueue.create({ from: 'claude', text: 'Проверка: скажи синий маяк.' });
  try {
    assert.equal(ring.ok, true);
    const base = `http://127.0.0.1:${await bridge.start(0)}`;
    const w = await (await fetch(`${base}/ring/wait?timeout=1`, { headers: hdr })).json();
    assert.equal(w.ring.id, ring.id);
    assert.equal(speaks, 1, 'synthesis started before the answer');
    assert.equal(lastOpts?.accentMode, 'off', 'calls speak with Qwen stresses only');
    const sp = await (await fetch(`${base}/speak`, { method: 'POST', headers: hdr, body: JSON.stringify({ text: ring.text, inline: true }) })).json();
    assert.equal(sp.ok, true);
    assert.equal(Buffer.from(sp.audioBase64, 'base64').toString(), `GREET_${ring.text.length}`);
    assert.equal(speaks, 1, '/speak used the prepared line');
    const other = await (await fetch(`${base}/speak`, { method: 'POST', headers: hdr, body: JSON.stringify({ text: 'Другое' }) })).json();
    assert.equal(other.audioBase64, undefined, 'no inline unless asked');
    assert.equal(speaks, 2);
  } finally {
    ringQueue.hangUp(ring.id);
    bridge.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('/call/turn streams the reply as one Opus stream (or raw PCM) when the phone can play it', async () => {
  const voice = require('../src/main/voice');
  const realStream = voice.synthStream;
  const realMissing = voice.missing;
  // fake TTS: 0.6 s of tone per sentence in 0.2 s blocks, as qwentts streams it
  let calls = 0;
  voice.synthStream = async (_text, _cfg, onPiece) => {
    calls++;
    for (let k = 0; k < 3; k++) {
      const pcm = Buffer.alloc(24000 * 0.2 * 2);
      for (let i = 0; i < 24000 * 0.2; i++) pcm.writeInt16LE(Math.round(9000 * Math.sin(i / 9)), i * 2);
      const h = Buffer.alloc(44); h.write('RIFF', 0); h.writeUInt32LE(36 + pcm.length, 4); h.write('WAVEfmt ', 8);
      h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(24000, 24);
      h.writeUInt32LE(48000, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(pcm.length, 40);
      await onPiece(Buffer.concat([h, pcm]));
    }
  };
  voice.missing = () => [];
  let format = 'opus';
  const { bridge, tmp } = makeBridge({ synthCallSentence: undefined, callAudioFormat: () => format });
  try {
    const base = `http://127.0.0.1:${await bridge.start(0)}`;
    const started = await (await fetch(`${base}/call/start`, { method: 'POST', headers: hdr, body: JSON.stringify({ chatId: 'o1' }) })).json();
    const turn = async () => sse(await (await fetch(`${base}/call/turn`, {
      method: 'POST', headers: { ...hdr, accept: 'text/event-stream' },
      body: JSON.stringify({ callId: started.callId, text: 'Алло', stream: true, inlineAudio: true, audioFormats: ['opus', 'pcm', 'mp3'] }),
    })).text());

    const ev = await turn();
    const head = ev.find((e) => e.ev === 'opus-head');
    assert.ok(head, 'OpusHead first');
    assert.equal(Buffer.from(head.data.b64, 'base64').toString('ascii', 0, 8), 'OpusHead');
    let packets = 0;
    for (const e of ev.filter((x) => x.ev === 'opus')) {
      const b = Buffer.from(e.data.b64, 'base64');
      for (let o = 0; o < b.length;) { const n = b.readUInt16LE(o); assert.ok(n > 0 && o + 2 + n <= b.length); o += 2 + n; packets++; }
    }
    assert.ok(calls >= 1 && packets >= calls * 30, `20 ms packets for ${calls * 0.6} s of speech: ${packets}`);
    assert.ok(ev.findIndex((e) => e.ev === 'opus-end') < ev.findIndex((e) => e.ev === 'done'));
    assert.equal(ev.filter((e) => e.ev === 'audio').length, 0, 'no MP3 pieces');

    format = 'pcm';
    calls = 0;
    const ev2 = await turn();
    const pcmBytes = ev2.filter((e) => e.ev === 'pcm').reduce((n, e) => n + Buffer.from(e.data.b64, 'base64').length, 0);
    assert.equal(pcmBytes, calls * 3 * 24000 * 0.2 * 2, 'every sample once');
    assert.ok(ev2.some((e) => e.ev === 'pcm-end'));
  } finally {
    voice.synthStream = realStream;
    voice.missing = realMissing;
    bridge.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
