'use strict';
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
// Usage: node fixture.cjs <run-dir> [code-root] [one|phrases]
// Same stand as Dot's 18:10 run (Tor-only door, fixed reply, greeting prepared before the ring),
// plus a count of new sockets: at this server every new socket is a new Tor stream from the phone.
const runDir = path.resolve(process.argv[2] || path.join(__dirname, 'run-' + Date.now()));
fs.mkdirSync(runDir, { recursive: true });
const root = path.resolve(process.argv[3] || path.join(__dirname, '..', '..'));
const pieces = process.argv[4] === 'phrases' ? 'phrases' : 'one';
// 'long': a reply of several sentences, to hear the seams between many pieces
const longReply = process.argv[5] === 'long';
// reply audio to the phone: 'opus' (one continuous stream), 'pcm' (raw, the reference) or 'mp3' (pieces)
const audioFormat = ['opus', 'pcm', 'mp3'].includes(process.argv[6]) ? process.argv[6] : 'mp3';
const t0 = performance.now(); const rel = () => Math.round(performance.now() - t0);
const home = path.join(process.env.APPDATA, 'capri-desktop');
const token = fs.readFileSync(path.join(home, 'phone-link.txt'), 'utf8').match(/^token=(\S+)/m)?.[1];
if (!token || token.length < 16) throw new Error('Configured PC bridge token unavailable');
const { PhoneBridge, tokenMatches } = require(path.join(root, 'src/main/phone.js'));
const { ringQueue } = require(path.join(root, 'src/main/phone-ring.js'));
const voice = require(path.join(root, 'src/main/voice'));
// RuAccent: on, as in the working Altair (default venv path); 'noaccent' as the 8th argument turns it off, like
// Dot's stands before 21.12 that pointed accentPython at a missing file
// 'dict': only our stress-fixes.json, no RUAccent model (21.12 A/B)
// calls now force 'off' in PhoneBridge (21.12); 'model' / 'dict' here only matter for an older code root
const accentMode = process.argv[7] === 'model' ? 'model' : process.argv[7] === 'dict' ? 'dict' : 'off';
const accentOn = accentMode === 'model';
const voiceCfg = { ttsPort: 18767, ttsIdleMin: 3, accentMode };
if (voice.missing(voiceCfg).length) throw new Error('Local Qwen TTS assets unavailable');
// load the stress model at once (~8 s), so the greeting prepared before the ring already has its stresses
if (accentOn) require(path.join(root, 'src/main/voice/accent.js')).start(voiceCfg);
let greeting = null; let warming = false; const originalStream = voice.synthStream;
voice.synthStream = async (text, cfg, onPiece, options) => {
  const started = performance.now(); let pieces = 0;
  try {
    await originalStream(text, cfg, async (wav) => {
      if (++pieces === 1) times.push({ phase: 'tts-reply-first-wav', ms: Math.round(performance.now()-started) });
      return onPiece(wav);
    }, options);
    times.push({ phase: 'tts-reply-complete', ms: Math.round(performance.now()-started), pieces });
  } catch (e) { times.push({ phase: 'tts-reply-error', error: e.name }); throw e; }
};

const bridge = new PhoneBridge({
  token: () => token, artifactsDir: runDir, callAudioFormat: () => audioFormat, contextLimits: () => ({}), externalBlocked: () => true, callEars: 'emotion,ced,cam',
  voiceConfig: () => voiceCfg,
  speak: async () => {
    if (!greeting) throw new Error('Greeting is not prewarmed');
    times.push({ phase: 'tts-opening-served', bytes: greeting.length });
    return greeting;
  },
  ...(pieces === 'one' && { synthCallSentence: async (text, opts) => {
    const started = performance.now();
    try {
      const wav = await voice.synth(text, voiceCfg, { ...opts, timeoutMs: 30000 });
      const ms = Math.round(performance.now()-started);
      const mp3 = await voice.toMp3(wav);
      if (mp3.length < 512) throw new Error('Invalid MP3');
      times.push({ phase:'tts-reply-one-mp3', synthMs:ms, totalMs:Math.round(performance.now()-started), bytes:mp3.length });
      return new Uint8Array(mp3);
    } catch (e) { times.push({ phase:'tts-reply-error', error:e.name }); throw e; }
  } }),
});
const sessionStart = bridge.callEngine.start.bind(bridge.callEngine);
bridge.callEngine.start = (args) => sessionStart({ ...args, chatId: '', history: [], ephemeral: true, model: 'auto' });
let audioFetched = 0, listenBytes = 0, listenBodies = 0, headerErrors = 0, authRejected = 0, wakeSeen = 0, listenSeen = 0, listenOk = 0, turnSeen = 0, phraseMatched = false, usersHungUp = false;
const times = []; let asrStart = 0; let earsReady = false, torReady = false, torEvent = 'starting', ring = null, armed = false, diagnostics = null;
const realFetch = globalThis.fetch;
globalThis.fetch = async (target, options) => {
  const isAsr = target === 'http://127.0.0.1:8766/v1/audio/transcriptions';
  if (isAsr) asrStart = performance.now();
  const r = await realFetch(target, options);
  if (isAsr && asrStart) times.push({ phase: 'asr-response', ms: Math.round(performance.now()-asrStart), status: r.status });
  if (target === 'http://127.0.0.1:8766/v1/audio/transcriptions' && r.ok) {
    const data = await r.clone().json().catch(() => ({}));
    const { callEarNames, safeCallExtras } = require(path.join(root, 'src/main/ears/call-extras.js'));
    if (data.callEars) diagnostics = safeCallExtras(callEarNames('emotion,ced,cam'), data.callEars);
    const bytes = options?.body?.get('file')?.size;
    times.push({phase:'asr-result', hasText:Boolean(String(data.text || '').trim()),
      wavMs: Number.isFinite(bytes) ? Math.max(0, Math.round((bytes-44)/32)) : null,
      emotion:diagnostics?.emotion?.status, ced:diagnostics?.ced?.status, cam:diagnostics?.cam?.status});
  }
  return r;
};
const out = path.join(runDir, 'status.json');
let sockets = 0; const socketIds = new WeakMap();
function report(state = 'running') {
  fs.writeFileSync(out, JSON.stringify({
    root, pieces, audioFormat, accent: accentMode, sockets, times: times.slice(-600), state, serverReady: Boolean(server.listening), torReady, torEvent, earsReady, diagnostics, authRejected, audioFetched, listenBytes, listenBodies, headerErrors, wakeSeen, listenSeen, listenOk, turnSeen, phraseMatched,
    ring: ring ? ringQueue.status(ring.id).state : null, usersHungUp
  }));
}
bridge.reply = async (flags) => {
  turnSeen++;
  const phrase = String(flags.text || "").toLowerCase();
  phraseMatched ||= phrase.includes('синий') && phrase.includes('маяк');
  const reply = longReply
    ? 'Я услышала тебя. Сейчас я скажу длинную реплику, чтобы проверить, как звучат стыки между кусками. '
      + 'Каждое предложение синтезируется отдельно и приходит на телефон по мере готовности. '
      + 'Если всё работает правильно, ты услышишь ровную речь без запинок и пауз на стыках. '
      + 'А в конце я спрошу, как тебе звучание.'
    : 'Я услышала тебя. Эту реплику я озвучила прямо сейчас.';
  flags.onDelta?.(reply);
  return { reply, brain: 'local-ring-fixture' };
};
const allowed = new Set([
  '/ping','/ring/wait','/ring/answer','/ring/hangup','/call/start','/call/status','/call/controls',
  '/call/listen','/call/turn','/call/end','/call/interrupt','/speak',
]);
const server = http.createServer((req, res) => {
  const loc = new URL(req.url, 'http://127.0.0.1');
  if (loc.pathname !== '/ring/wait') times.push({ phase: 'req', path: loc.pathname.startsWith('/audio/') ? '/audio' : loc.pathname,
    socket: socketIds.get(req.socket), at: rel() });
  const isAudio = /^\/audio\/[a-f0-9]{32}\.mp3$/.test(loc.pathname);
  if (!allowed.has(loc.pathname) && !isAudio) return bridge.send(res, 404, { ok: false });
  if (!tokenMatches(req.headers['x-capri-token'], token)) { authRejected++; report(); return bridge.send(res, 401, { ok: false }); }
  if (loc.pathname === '/ring/wait') wakeSeen++;
  if (loc.pathname === '/call/turn') times.push({phase:'turn-request'}); const arrived = performance.now(); if (loc.pathname === '/call/listen') {
    listenSeen++;
    req.on('data', (chunk) => { listenBytes += chunk.length; });
    req.once('end', () => { listenBodies++; times.push({phase:"upload-on-pc",ms:Math.round(performance.now()-arrived)}); report(); });
    req.once('aborted', () => report());
    report();
  }
  res.once('finish', () => {
    if (loc.pathname === "/call/listen" && res.statusCode === 200) {listenOk++; times.push({phase:"listen-on-pc",ms:Math.round(performance.now()-arrived)});}
    if (isAudio && res.statusCode === 200) { audioFetched++; times.push({phase:'audio-download-on-pc', ms:Math.round(performance.now()-arrived)}); }
    if (loc.pathname === '/call/end' && res.statusCode === 200) usersHungUp = true;
    report();
  });
  void bridge.handle(req, res).catch(() => { if (!res.headersSent) bridge.send(res, 500, {ok:false}); });
});
bridge.server = server;
// the same idle-socket timeout as PhoneBridge.start in the code under test (15 s before, 75 s after)
server.keepAliveTimeout = Number(/server\.keepAliveTimeout = ([\d_]+)/.exec(fs.readFileSync(path.join(root, 'src/main/phone.js'), 'utf8'))?.[1].replace(/_/g, '') || 15000);
server.on('connection', (s) => { socketIds.set(s, ++sockets); times.push({ phase: 'new-socket', socket: sockets, at: rel() }); });
server.on('clientError', (_error, socket) => { headerErrors++; report(); socket.destroy(); });
let forward, ears;
function stop(state) {
  clearInterval(loop);
  clearTimeout(timer);
  if (ring && ringQueue.status(ring.id).state === 'ringing') ringQueue.hangUp(ring.id);
  voice.stop(); if (forward) forward.kill();
  if (ears) ears.kill();
  server.close();
  server.closeAllConnections();
  report(state);
  setTimeout(() => process.exit(state === 'timeout' ? 2 : 0), 300).unref();
}
const timer = setTimeout(() => stop('timeout'), 450000);
const loop = setInterval(() => {
  if (torReady && earsReady && !warming) {
    warming = true;
    const started = performance.now();
    void voice.synth('Это живой голос Альты. Скажи: синий маяк сегодня виден издалека.', voiceCfg, { timeoutMs: 30000 })
      .then(wav => voice.toMp3(wav)).then(mp3 => {
        if (mp3.length < 512) throw new Error('Invalid MP3');
        greeting = mp3;
        times.push({ phase:'tts-prewarm-ready', ms:Math.round(performance.now()-started), bytes:mp3.length });
        report();
      }).catch(e => { times.push({phase:'tts-prewarm-error',error:e.name}); stop('tts-prewarm-error'); });
  }
  if (!armed && torReady && wakeSeen > 0 && earsReady && greeting && fs.existsSync(path.join(runDir, 'arm.once'))) {
    armed = true;
    ring = ringQueue.create({ from: 'altair', title: 'Проверка звонилки', text: 'Проверка живого голоса. Скажи: синий маяк сегодня виден издалека.', ttlMs: 120000 });
    if (!ring.ok) return stop('ring-failed');
    report();
  }
  if (ring) {
    const s = ringQueue.status(ring.id).state;
    if (usersHungUp || ['declined', 'missed', 'ended', 'cancelled'].includes(s)) return stop('finished');
  }
  if (fs.existsSync(path.join(runDir, 'stop.once'))) return stop('stopped');
}, 250);
function bootEars() {
  const script = path.join(root, 'src/main/ears/ears-host.js');
  const args = JSON.stringify({ dir: 'D:\\Capri\\models\\ears', port: 8766, data: runDir, threads: 2 });
  const env = { ...process.env, NODE_PATH: 'D:\\Capri\\capri-desktop\\node_modules' };
  ears = spawn(process.execPath, [script, args], { windowsHide: true, env, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  ears.on('message', (message) => { if (message.ready) { earsReady = true; report(); } });
  ears.on('error', () => report('ears-error'));
  ears.on('exit', () => { earsReady = false; if (server.listening) report('ears-exited'); });
}
server.listen(0, '127.0.0.1', () => {
  const linkHome = 'D:\\Capri\\tools\\altai-link'; const bin = path.join(linkHome, 'altai-link.exe');
  forward = spawn("D:/Capri/wt-link-ring/target/debug/altai-link.exe", ['serve', '--state', path.join(linkHome, 'state'), '--clients', path.join(linkHome, 'clients'), '--forward', '127.0.0.1:' + server.address().port], {
    windowsHide: true, env: { ...process.env, ALTAI_LINK_DIAG_TOR_ONLY: '1' }, stdio: ['ignore','pipe','ignore'],
  });
  const lines = require('node:readline').createInterface({ input: forward.stdout });
  lines.on('line', (line) => {
    try {
      const event = JSON.parse(line).event;
      if (['ready','bootstrapped','status','bridge_down','fatal','stream_error','starting'].includes(event)) torEvent = event;
      if (event === 'ready') torReady = true;
      if (event === 'fatal') torReady = false;
      if (server.listening) report();
    } catch {}
  });
  forward.on('error', () => report('tor-error'));
  forward.on('exit', () => { torReady = false; if (server.listening) report('tor-exited'); });
  realFetch('http://127.0.0.1:8766/health', {signal: AbortSignal.timeout(800)}).then(() => {
    stop('ear-port-conflict');
  }).catch(bootEars);
  report();
});
process.on('SIGINT', () => stop('stopped'));
process.on('SIGTERM', () => stop('stopped'));
