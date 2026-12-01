'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');

const { describeMatch: musicIdDescribe } = require('./ears/music-id');
const DEFAULT_WHISPER_URL = 'http://127.0.0.1:8766'; // her ears (ears/); the old Whisper sat on 8765
const MEDIA_TIMEOUT_MS = 120000;
const SHORT_CLIP_MAX_SEC = 180;
const FULL_LISTEN_MAX_SEC = 2 * 3600; // no captions: the ears hear up to two hours of a video
const WIN_FONT = 'C:/Windows/Fonts/consola.ttf';

// YouTube answers the VPN's address with "sign in to confirm you're not a bot"; her MAIN browser profile
// is signed in, so yt-dlp borrows its cookies, for YouTube links only (Danyal 2026-12-01).
const YT_HOST = /(?:^|\.)(?:youtube\.com|youtu\.be|youtube-nocookie\.com)$/i;
function ytCookieArgs(target, cookiesFrom) {
  if (!cookiesFrom) return [];
  try { return YT_HOST.test(new URL(String(target)).hostname) ? ['--cookies-from-browser', String(cookiesFrom)] : []; } catch { return []; }
}

function execFilePromise(bin, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { windowsHide: true, maxBuffer: 8 * 1024 * 1024, ...opts }, (err, stdout, stderr) => {
      if (err) {
        const msg = String(stderr || stdout || err.message || 'exec failed').trim();
        return reject(Object.assign(new Error(msg), { code: err.code, stdout, stderr }));
      }
      resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

function findBin(preferred, fallbackName, wingetRel = null) {
  if (preferred && fs.existsSync(preferred)) return preferred;
  if (wingetRel && process.env.LOCALAPPDATA) {
    const candidate = path.join(process.env.LOCALAPPDATA, wingetRel);
    if (fs.existsSync(candidate)) return candidate;
  }
  return fallbackName;
}

function defaultBins() {
  return {
    ffmpegBin: findBin('C:\\ProgramData\\chocolatey\\bin\\ffmpeg.exe', 'ffmpeg'),
    ffprobeBin: findBin('C:\\ProgramData\\chocolatey\\bin\\ffprobe.exe', 'ffprobe'),
    ytDlpBin: findBin('yt-dlp', 'yt-dlp', path.join('Microsoft', 'WinGet', 'Links', 'yt-dlp.exe')),
    whisperUrl: DEFAULT_WHISPER_URL,
  };
}

function formatSec(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(rem)}` : `${pad(m)}:${pad(rem)}`;
}

/** Parse WebVTT / SRT subtitle content into compact deduplicated `[MM:SS] line` text. */
function parseSubtitles(raw, { maxChars = 400000 } = {}) { // whole captions; readers fit them (fitTranscript)
  const lines = String(raw || '').replace(/\r/g, '').split('\n');
  const out = [];
  let curTs = '';
  const seen = new Set();
  const tsRe = /^(\d{1,2}:)?\d{2}:\d{2}[.,]\d{3}\s+-->/;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line === 'WEBVTT' || /^\d+$/.test(line) || /^(?:Kind|Language):/i.test(line) || /^NOTE\b/i.test(line)) continue;
    if (tsRe.test(line)) {
      const m = line.match(/^(?:(\d{1,2}):)?(\d{2}):(\d{2})/);
      if (m) {
        const hh = m[1] ? Number(m[1]) : 0;
        curTs = hh > 0 ? `${String(hh).padStart(2, '0')}:${m[2]}:${m[3]}` : `${m[2]}:${m[3]}`;
      }
      continue;
    }
    const clean = line
      .replace(/<\d{2}:\d{2}:\d{2}[.,]\d{3}>/g, '')
      .replace(/<[^>]+>/g, '')
      .replace(/&nbsp;/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(curTs ? `[${curTs}] ${clean}` : clean);
  }
  return out.join('\n').slice(0, maxChars);
}

function formatAudioEvents(events) {
  if (!Array.isArray(events) || !events.length) return '';
  return events.map((ev) => {
    const labels = (ev.labels || []).map((l) => `${l.ru || l.tag} (${Math.round((l.score || 0) * 100)}%)`).join(', ');
    return `[${formatSec(ev.startSec)}–${formatSec(ev.endSec)}] ${labels}`;
  }).filter((l) => !l.endsWith('] ')).join('\n');
}

function drawtextFontFilter() {
  if (process.platform !== 'win32') return '';
  const fontEsc = WIN_FONT.replace(':', '\\:');
  return fs.existsSync(WIN_FONT) ? `fontfile='${fontEsc}':` : '';
}

async function probeDuration(file, { ffprobeBin, execImpl = execFilePromise } = {}) {
  try {
    const { stdout } = await execImpl(ffprobeBin || 'ffprobe', [
      '-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file,
    ], { timeout: 15000 });
    const d = Number(String(stdout).trim());
    return Number.isFinite(d) && d > 0 ? d : 0;
  } catch {
    return 0;
  }
}

/** Combine an ordered list of frame image files into up to `maxSheets` 3x3 JPEG contact sheets (base64). */
async function tilesFromFrames(framePaths, workDir, { ffmpegBin = 'ffmpeg', execImpl = execFilePromise, maxSheets = 2 } = {}) {
  const valid = [].concat(framePaths || []).filter((p) => p && fs.existsSync(p));
  if (!valid.length) return [];
  const sheets = [];
  for (let i = 0; i < valid.length && sheets.length < maxSheets; i += 9) {
    const chunk = valid.slice(i, i + 9);
    const cols = Math.min(3, chunk.length);
    const rows = Math.ceil(chunk.length / 3);
    const listFile = path.join(workDir, `sheet-${sheets.length}.txt`);
    const outJpg = path.join(workDir, `sheet-${sheets.length}.jpg`);
    // Repeat last frame if chunk < cols*rows so tile fills cleanly, or let tile handle missing padding cleanly
    const inputs = [];
    for (const f of chunk) inputs.push('-i', f);
    const filterParts = [];
    for (let k = 0; k < chunk.length; k += 1) {
      filterParts.push(`[${k}:v]scale=426:240:force_original_aspect_ratio=decrease,pad=426:240:(ow-iw)/2:(oh-ih)/2:color=black[v${k}]`);
    }
    const concatRefs = chunk.map((_, k) => `[v${k}]`).join('');
    filterParts.push(`${concatRefs}concat=n=${chunk.length}:v=1:a=0,tile=${cols}x${rows}:padding=4:margin=4:color=0x111111[out]`);
    try {
      await execImpl(ffmpegBin, [
        '-y', '-v', 'error',
        ...inputs,
        '-filter_complex', filterParts.join(';'),
        '-map', '[out]', '-frames:v', '1', '-q:v', '4', outJpg,
      ], { timeout: 45000 });
      if (fs.existsSync(outJpg)) sheets.push(fs.readFileSync(outJpg).toString('base64'));
    } catch {
      // Fallback: attach individual keyframes if complex filter fails
      for (const f of chunk.slice(0, 3)) {
        try { sheets.push(fs.readFileSync(f).toString('base64')); } catch {}
      }
    }
    void listFile;
  }
  return sheets;
}

/**
 * Extract 9 or 18 evenly-spaced frames with optional timestamp burn-in and pack them into 1-2 3x3 contact sheets.
 */
async function extractContactSheets(videoFile, workDir, opts = {}) {
  const bins = { ...defaultBins(), ...opts };
  const execImpl = opts.execImpl || execFilePromise;
  const durationSec = Number.isFinite(opts.durationSec) ? opts.durationSec : await probeDuration(videoFile, { ffprobeBin: bins.ffprobeBin, execImpl });
  const targetFrames = durationSec > 18 ? 18 : 9;
  const maxSheets = Math.min(opts.maxSheets || 2, Math.ceil(targetFrames / 9));
  const timestampsSec = [];
  const frames = [];
  const fontPrefix = drawtextFontFilter();

  for (let i = 0; i < targetFrames; i += 1) {
    const at = durationSec > 0.5
      ? Math.max(0, Math.min(durationSec - 0.1, durationSec * (0.04 + 0.92 * (targetFrames === 1 ? 0.5 : i / (targetFrames - 1)))))
      : i * 1.5;
    const outFrame = path.join(workDir, `frame-${String(i).padStart(2, '0')}.jpg`);
    const label = formatSec(at).replace(':', '\\:');
    const drawFilter = fontPrefix
      ? `scale=426:240:force_original_aspect_ratio=decrease,pad=426:240:(ow-iw)/2:(oh-ih)/2:color=black,drawtext=${fontPrefix}text='${label}':x=8:y=8:fontsize=18:fontcolor=white:box=1:boxcolor=black@0.65:boxborderw=4`
      : 'scale=426:240:force_original_aspect_ratio=decrease,pad=426:240:(ow-iw)/2:(oh-ih)/2:color=black';
    let ok = false;
    try {
      await execImpl(bins.ffmpegBin, [
        '-y', '-v', 'error', '-ss', at.toFixed(2), '-i', videoFile,
        '-frames:v', '1', '-vf', drawFilter, '-q:v', '4', outFrame,
      ], { timeout: 25000 });
      ok = fs.existsSync(outFrame);
    } catch {
      if (fontPrefix) {
        try {
          await execImpl(bins.ffmpegBin, [
            '-y', '-v', 'error', '-ss', at.toFixed(2), '-i', videoFile,
            '-frames:v', '1', '-vf', 'scale=426:240:force_original_aspect_ratio=decrease,pad=426:240:(ow-iw)/2:(oh-ih)/2:color=black', '-q:v', '4', outFrame,
          ], { timeout: 25000 });
          ok = fs.existsSync(outFrame);
        } catch {}
      }
    }
    if (!ok) {
      if (i > 0 && durationSec <= 0) break;
      continue;
    }
    timestampsSec.push(Math.round(at * 10) / 10);
    frames.push(outFrame);
  }

  const sheetsBase64 = await tilesFromFrames(frames, workDir, { ffmpegBin: bins.ffmpegBin, execImpl, maxSheets });
  const sheetLabels = [];
  for (let s = 0; s < sheetsBase64.length; s += 1) {
    const slice = timestampsSec.slice(s * 9, (s + 1) * 9);
    if (slice.length) sheetLabels.push(`Лист ${s + 1} (${slice.map(formatSec).join(', ')})`);
  }
  return { sheetsBase64, timestampsSec, durationSec, sheetLabels };
}

/**
 * Analyze the audio track: a 16 kHz mono WAV goes to her ears (ears/ — one request: who says what, the tone,
 * the sounds around, music), or only for the sounds when the captions already gave the words (`skipWhisper`).
 * The AST tagger that ran in Python next to Whisper is gone (2026-12-01): the ears' CED does it.
 */
async function analyzeMediaAudio(mediaFile, workDir, opts = {}) {
  const bins = { ...defaultBins(), ...opts };
  const execImpl = opts.execImpl || execFilePromise;
  const fetchImpl = opts.fetchImpl || fetch;
  const wavPath = path.join(workDir, 'audio-16k.wav');

  try {
    await execImpl(bins.ffmpegBin, [
      '-y', '-v', 'error', '-i', mediaFile, '-ar', '16000', '-ac', '1', '-vn', wavPath,
    ], { timeout: MEDIA_TIMEOUT_MS });
  } catch {
    return { hasAudio: false, transcript: '', audioEvents: [] };
  }
  if (!fs.existsSync(wavPath) || fs.statSync(wavPath).size < 100) {
    return { hasAudio: false, transcript: '', audioEvents: [] };
  }

  const wantWords = !opts.skipWhisper;
  const wantSounds = !opts.skipAudioEvents;
  let data = null;
  if (wantWords || (wantSounds && typeof opts.classifyAudio !== 'function')) {
    try {
      const form = new FormData();
      form.append('file', new Blob([fs.readFileSync(wavPath)], { type: 'audio/wav' }), 'audio.wav');
      form.append('response_format', 'verbose_json');
      form.append('mode', wantWords ? 'full' : 'sounds');
      const base = String(bins.whisperUrl || DEFAULT_WHISPER_URL).replace(/\/+$/, '').replace(/\/v1$/, '');
      // the ears run ~7x faster than real time on the CPU: give long files room (16 kHz mono = 32000 B/s)
      const audioSec = fs.statSync(wavPath).size / 32000;
      const res = await fetchImpl(`${base}/v1/audio/transcriptions`, { method: 'POST', body: form, signal: AbortSignal.timeout(Math.round(Math.max(180000, audioSec * 400))) }); // an integer, or it throws
      if (res?.ok) data = await res.json();
    } catch {}
  }
  let transcript = '';
  if (wantWords && data) {
    // the whole talk (no 7500 cap since 2026-12-01: a 20-minute video lost its second half); readers fit it with fitTranscript
    transcript = Array.isArray(data.segments) && data.segments.length
      ? mergeSpeakerLines(data.segments)
      : String(data.text || '').trim();
  }
  let audioEvents = [];
  if (wantSounds) {
    if (typeof opts.classifyAudio === 'function') {
      const custom = await opts.classifyAudio(wavPath).catch(() => null);
      if (Array.isArray(custom?.events)) audioEvents = custom.events;
    } else if (Array.isArray(data?.events)) {
      audioEvents = earsEvents(data.events);
    }
  }
  const music = data?.summary?.music || null;
  if (music && music.seconds >= 15 && typeof opts.identifyMusic === 'function') {
    try { music.track = await opts.identifyMusic(wavPath); } catch (err) { music.trackError = err.message; }
  }
  if (wantSounds && music?.spans?.length) { // every reader of audioEvents (chat, phone, tools) sees the music line too
    const bits = [music.track && `трек: ${musicIdDescribe(music.track)}`, music.genres.map((g) => g.label).join(', '), music.moods.length && `настроение: ${music.moods.map((m) => m.label).join(', ')}`,
      music.parts.length && `слышно: ${music.parts.map((p) => p.label).join(', ')}`].filter(Boolean);
    audioEvents.unshift({ startSec: music.spans[0].start, endSec: music.spans.at(-1).end,
      labels: [{ tag: 'Music summary', ru: `музыка${bits.length ? ` — ${bits.join('; ')}` : ''}`, score: music.genres[0]?.score ?? 1 }] });
  }
  return { hasAudio: true, transcript, audioEvents, music };
}

/** One line per turn: consecutive segments of the same voice (and tone) join, so a long talk stays readable. */
function mergeSpeakerLines(segments) {
  const turns = [];
  for (const seg of segments) {
    const text = String(seg.text || '').trim();
    if (!text) continue;
    const who = seg.speaker ? `${seg.speaker}${seg.emotion ? ` (${seg.emotion})` : ''}` : '';
    const last = turns.at(-1);
    if (last && last.who === who && seg.start - last.end < 3) { last.text += ` ${text}`; last.end = seg.end ?? seg.start; continue; }
    turns.push({ who, start: seg.start, end: seg.end ?? seg.start, text });
  }
  return turns.map((t) => `[${formatSec(t.start)}] ${t.who ? `${t.who}: ` : ''}${t.text}`).join('\n');
}

/**
 * Fit a transcript into a model's budget. Short ones pass whole; a long one is saved in full to a file
 * (the path goes to the model) and shown as evenly spaced excerpts over the whole timeline, so the end
 * of a video is never cut away.
 */
function fitTranscript(text, max = 6500, { saveDir = path.join(os.tmpdir(), 'capri-transcripts') } = {}) {
  const full = String(text || '');
  if (full.length <= max) return { text: full, file: '' };
  let file = '';
  try {
    fs.mkdirSync(saveDir, { recursive: true });
    file = path.join(saveDir, `transcript-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.txt`);
    fs.writeFileSync(file, full, 'utf8');
  } catch { file = ''; }
  const lines = full.split('\n');
  const parts = 6;
  const per = Math.floor((max - 200) / parts);
  const out = [];
  for (let p = 0; p < parts; p += 1) {
    let i = Math.floor((p * lines.length) / parts);
    const end = Math.floor(((p + 1) * lines.length) / parts);
    let chunk = '';
    for (; i < end && chunk.length + lines[i].length < per; i += 1) chunk += `${lines[i]}\n`;
    if (!chunk && i < end) chunk = `${lines[i].slice(0, per)}…\n`;
    out.push(chunk.trimEnd());
    if (p < parts - 1) out.push('[… пропуск …]');
  }
  return { text: out.join('\n'), file };
}

/** The ears' events ({ start, end, label, en, score }) in the shape formatAudioEvents reads. */
function earsEvents(events) {
  const byWindow = new Map();
  for (const e of events) {
    const k = `${e.start}-${e.end}`;
    const w = byWindow.get(k) || { startSec: e.start, endSec: e.end, labels: [] };
    w.labels.push({ tag: e.en || e.label, ru: e.label, score: e.score });
    byWindow.set(k, w);
  }
  return [...byWindow.values()].sort((a, b) => a.startSec - b.startSec).slice(0, 40);
}

/**
 * Inspect a local video/audio file: produces 3x3 contact sheets with timestamps + Whisper transcript + AudioSet events.
 */
async function analyzeLocalMedia(filePath, opts = {}) {
  if (!filePath || !fs.existsSync(filePath)) return { ok: false, error: 'Файл не найден.' };
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'capri-vid-'));
  try {
    const isAudioOnly = Boolean(opts.audioOnly);
    const [visual, audio] = await Promise.all([
      isAudioOnly
        ? Promise.resolve({ sheetsBase64: [], timestampsSec: [], durationSec: 0, sheetLabels: [] })
        : extractContactSheets(filePath, workDir, opts),
      analyzeMediaAudio(filePath, workDir, opts),
    ]);
    return {
      ok: true,
      durationSec: visual.durationSec || 0,
      sheetsBase64: visual.sheetsBase64 || [],
      sheetLabels: visual.sheetLabels || [],
      timestampsSec: visual.timestampsSec || [],
      hasAudio: audio.hasAudio,
      transcript: audio.transcript || '',
      audioEvents: audio.audioEvents || [],
      music: audio.music || null,
    };
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

/**
 * Watch a video or live stream by local path or URL (YouTube, Reels, X, 2ch, Twitch, m3u8).
 * Subtitles come first when available (saving GPU), falling back to Whisper + AudioSet ONNX + contact sheets.
 * If yt-dlp cannot extract a gated/JS player URL, invokes optional `browserCapture(url)` to sniff stream or screenshots.
 */
async function watchVideo({
  source = '',
  url = '',
  liveSeconds = 20,
  preferAudioEvents = true,
  browserCapture = null,
  progress = null,
  ...deps
} = {}) {
  const target = String(url || source || '').trim();
  if (!target) return { ok: false, error: 'Укажи URL ролика/стрима или путь к файлу.' };

  if (!/^https?:\/\//i.test(target)) {
    progress?.({ phase: 'media', text: `Разбираю локальное видео · ${path.basename(target)}` });
    return analyzeLocalMedia(target, deps);
  }

  const bins = { ...defaultBins(), ...deps };
  const execImpl = deps.execImpl || execFilePromise;
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'capri-watch-'));
  const secs = Math.max(10, Math.min(30, Math.trunc(Number(liveSeconds) || 20)));

  try {
    let meta = null;
    let subtitleText = '';
    const isDirectMedia = /\.(?:mp4|webm|mov|mkv|avi)(?:$|\?)/i.test(target);
    const isHls = /\.m3u8(?:$|\?)/i.test(target);

    if (!isDirectMedia && !isHls) {
      progress?.({ phase: 'media', text: 'Проверяю метаданные и субтитры (yt-dlp)' });
      try {
        const subTpl = path.join(workDir, 'subs.%(ext)s');
        const { stdout } = await execImpl(bins.ytDlpBin, [
          '--no-playlist', '--skip-download', '--write-subs', '--write-auto-subs',
          '--sub-langs', 'ru.*,ru,en.*,en', '--sub-format', 'vtt/srt',
          '--dump-single-json', '-o', subTpl, ...ytCookieArgs(target, deps.ytCookiesFrom), '--', target,
        ], { timeout: 30000 });
        meta = JSON.parse(stdout);
        const subFile = fs.readdirSync(workDir).find((f) => /\.(?:vtt|srt)$/i.test(f));
        if (subFile) {
          subtitleText = parseSubtitles(fs.readFileSync(path.join(workDir, subFile), 'utf8'));
        }
      } catch { /* fallback below: direct ffmpeg/yt-dlp or browserCapture */ }
    }

    const isLive = Boolean(meta?.is_live || isHls || /(?:twitch\.tv|kick\.com|\/live\b)/i.test(target));
    const videoFile = path.join(workDir, 'clip.mp4');
    let downloadedOk = false;

    if (isLive) {
      progress?.({ phase: 'media', text: `Стрим · снимаю свежий срез ${secs} сек` });
      let streamUrl = isHls ? target : '';
      if (!streamUrl) {
        try {
          const { stdout } = await execImpl(bins.ytDlpBin, [
            '--no-playlist', '-g', '-f', 'best[height<=480]/best', ...ytCookieArgs(target, deps.ytCookiesFrom), '--', target,
          ], { timeout: 25000 });
          streamUrl = String(stdout).split(/\r?\n/).find((l) => /^https?:\/\//i.test(l.trim()))?.trim() || '';
        } catch {}
      }
      if (streamUrl) {
        try {
          await execImpl(bins.ffmpegBin, [
            '-y', '-v', 'error', '-t', String(secs), '-i', streamUrl,
            '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', videoFile,
          ], { timeout: 60000 });
          downloadedOk = fs.existsSync(videoFile) && fs.statSync(videoFile).size > 1000;
        } catch {
          try {
            await execImpl(bins.ffmpegBin, [
              '-y', '-v', 'error', '-t', String(secs), '-i', streamUrl, '-c', 'copy', videoFile,
            ], { timeout: 60000 });
            downloadedOk = fs.existsSync(videoFile) && fs.statSync(videoFile).size > 1000;
          } catch {}
        }
      }
    } else {
      progress?.({ phase: 'media', text: 'Забираю лёгкий видеопоток (<=480p) для кадров и звука' });
      // With captions the words are known: a short clip is enough for frames and sounds. Without them the ears
      // must hear the whole thing (up to FULL_LISTEN_MAX_SEC), so the whole video comes, smaller (360p).
      const duration = Number(meta?.duration || 0);
      const wholeForEars = !subtitleText && duration > SHORT_CLIP_MAX_SEC;
      const h = wholeForEars ? 360 : 480;
      const dlArgs = [
        '--no-playlist', '--max-filesize', wholeForEars ? '400M' : '120M',
        '-f', `bestvideo[height<=${h}][ext=mp4]+bestaudio[ext=m4a]/best[height<=${h}][ext=mp4]/best[height<=${h}]/best`,
        '--merge-output-format', 'mp4',
      ];
      if (duration > (wholeForEars ? FULL_LISTEN_MAX_SEC : SHORT_CLIP_MAX_SEC)) {
        dlArgs.push('--download-sections', `*0-${wholeForEars ? FULL_LISTEN_MAX_SEC : SHORT_CLIP_MAX_SEC}`);
      }
      dlArgs.push(...ytCookieArgs(target, deps.ytCookiesFrom), '-o', videoFile, '--', target);
      try {
        await execImpl(bins.ytDlpBin, dlArgs, { timeout: wholeForEars ? Math.round(Math.max(MEDIA_TIMEOUT_MS, Math.min(duration, FULL_LISTEN_MAX_SEC) * 250)) : MEDIA_TIMEOUT_MS });
        downloadedOk = fs.existsSync(videoFile) && fs.statSync(videoFile).size > 1000;
      } catch {
        // Direct fallback via ffmpeg for raw mp4/webm links
        if (isDirectMedia) {
          try {
            await execImpl(bins.ffmpegBin, ['-y', '-v', 'error', '-t', String(SHORT_CLIP_MAX_SEC), '-i', target, '-c', 'copy', videoFile], { timeout: 60000 });
            downloadedOk = fs.existsSync(videoFile) && fs.statSync(videoFile).size > 1000;
          } catch {}
        }
      }
    }

    // Fallback: open / click Play inside Camoufox to capture hidden stream URL or player screenshots
    if (!downloadedOk && typeof browserCapture === 'function') {
      progress?.({ phase: 'media', text: 'Пробую перехватить встроенный плеер в браузере' });
      const cap = await browserCapture(target).catch(() => null);
      if (cap?.streamUrl) {
        const capLive = /\.m3u8/i.test(cap.streamUrl);
        try {
          await execImpl(bins.ffmpegBin, [
            '-y', '-v', 'error', '-t', String(capLive ? secs : SHORT_CLIP_MAX_SEC),
            '-i', cap.streamUrl, '-c', 'copy', videoFile,
          ], { timeout: 60000 });
          downloadedOk = fs.existsSync(videoFile) && fs.statSync(videoFile).size > 1000;
        } catch {}
      }
      if (!downloadedOk && Array.isArray(cap?.framePaths) && cap.framePaths.length) {
        try {
          const sheetsBase64 = await tilesFromFrames(cap.framePaths, workDir, { ffmpegBin: bins.ffmpegBin, execImpl, maxSheets: 1 });
          return {
            ok: true,
            source: 'browser-capture',
            title: cap.title || meta?.title || target,
            url: cap.url || target,
            isLive,
            sheetsBase64,
            sheetLabels: [`Снимки встроенного плеера (${cap.framePaths.length} кадров)`],
            transcript: subtitleText,
            audioEvents: [],
            note: 'Плеер снят серией кадров прямо из вкладки браузера (без прямой аудиодорожки).',
          };
        } finally {
          if (cap.frameDir) fs.rmSync(cap.frameDir, { recursive: true, force: true });
        }
      }
    }

    if (!downloadedOk && subtitleText) {
      return {
        ok: true,
        source: 'subtitles-only',
        title: meta?.title || target,
        uploader: meta?.uploader || meta?.channel || '',
        durationSec: meta?.duration || 0,
        url: target,
        isLive,
        sheetsBase64: [],
        sheetLabels: [],
        transcript: subtitleText,
        audioEvents: [],
      };
    }

    if (!downloadedOk) {
      return { ok: false, error: 'Не удалось извлечь видеопоток или кадры (возможно DRM, закрытый доступ или проверка «не робот»).' };
    }

    progress?.({ phase: 'media', text: subtitleText ? 'Нарезаю кадры, уши слушают звуки и музыку' : 'Нарезаю кадры, уши слушают речь, голоса, звуки и музыку' });
    const skipWhisper = Boolean(subtitleText);
    const skipAudioEvents = !preferAudioEvents;
    const analysis = await analyzeLocalMedia(videoFile, { ...deps, skipWhisper, skipAudioEvents });
    return {
      ok: true,
      source: isLive ? 'live-slice' : (subtitleText ? 'subs+media' : 'whisper+media'),
      title: meta?.title || target,
      uploader: meta?.uploader || meta?.channel || '',
      durationSec: meta?.duration || analysis.durationSec || 0,
      url: target,
      isLive,
      ...(isLive ? { liveSliceSec: secs } : {}),
      sheetsBase64: analysis.sheetsBase64,
      sheetLabels: analysis.sheetLabels,
      timestampsSec: analysis.timestampsSec,
      hasAudio: analysis.hasAudio,
      transcript: subtitleText || analysis.transcript || '',
      subtitleSource: subtitleText ? 'captions' : (analysis.transcript ? 'whisper' : 'none'),
      audioEvents: analysis.audioEvents || [],
    };
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

/** Render up to 9 local images into a compact numbered (#1, #2, ...) contact sheet JPEG in base64 for VLM verification. */
async function buildLabeledImageSheet(imagePaths, opts = {}) {
  const paths = [].concat(imagePaths || []).filter((p) => p && fs.existsSync(p)).slice(0, 9);
  if (!paths.length) return { base64: '', count: 0 };
  const bins = { ...defaultBins(), ...opts };
  const execImpl = opts.execImpl || execFilePromise;
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'capri-imgsheet-'));
  try {
    const labeled = [];
    const fontPrefix = drawtextFontFilter();
    for (let i = 0; i < paths.length; i += 1) {
      const outFrame = path.join(workDir, `tile-${i}.jpg`);
      const tag = `#${i + 1}`;
      const vf = fontPrefix
        ? `scale=360:240:force_original_aspect_ratio=decrease,pad=360:240:(ow-iw)/2:(oh-ih)/2:color=black,drawtext=${fontPrefix}text='${tag}':x=8:y=8:fontsize=20:fontcolor=white:box=1:boxcolor=black@0.75:boxborderw=5`
        : 'scale=360:240:force_original_aspect_ratio=decrease,pad=360:240:(ow-iw)/2:(oh-ih)/2:color=black';
      try {
        await execImpl(bins.ffmpegBin, ['-y', '-v', 'error', '-i', paths[i], '-frames:v', '1', '-vf', vf, '-q:v', '5', outFrame], { timeout: 15000 });
        if (fs.existsSync(outFrame)) labeled.push(outFrame);
      } catch {}
    }
    if (labeled.length) {
      const sheets = await tilesFromFrames(labeled, workDir, { ffmpegBin: bins.ffmpegBin, execImpl, maxSheets: 1 });
      if (sheets[0]) return { base64: sheets[0], count: labeled.length };
    }
    if (paths.length === 1 && fs.statSync(paths[0]).size <= 2 * 1024 * 1024) {
      return { base64: fs.readFileSync(paths[0]).toString('base64'), count: 1 };
    }
    return { base64: '', count: 0 };
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

module.exports = {
  DEFAULT_WHISPER_URL,
  ytCookieArgs,
  fitTranscript,
  mergeSpeakerLines,
  defaultBins,
  execFilePromise,
  formatSec,
  parseSubtitles,
  formatAudioEvents,
  tilesFromFrames,
  extractContactSheets,
  buildLabeledImageSheet,
  analyzeMediaAudio,
  analyzeLocalMedia,
  watchVideo,
};
