'use strict';

// Her eyes (2026-12-04): LiquidAI LFM3-VL-2B (Q8_0) in Ollama's bundled llama-server on the iGPU
// (AMD Radeon 780M via Vulkan1, 0 MiB RTX 4060 VRAM). One sidecar on 127.0.0.1:8768, started on first
// image/video/screen request, put to sleep after an idle spell OR automatically before a heavy local
// brain (Qwen4 / Gemma 26B / Inkling) loads on CUDA to keep Windows commit/RAM clean.

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const OLLAMA_LIB_DIR = path.join(process.env.LOCALAPPDATA || 'C:\\Users\\user\\AppData\\Local', 'Programs', 'Ollama', 'lib', 'ollama');
const OLLAMA_MODELS_DIR = process.env.OLLAMA_MODELS || 'D:\\Capri\\ollama-models';

const DEFAULTS = Object.freeze({
  eyesEnabled: true,
  eyesServer: path.join(OLLAMA_LIB_DIR, 'llama-server.exe'),
  eyesCwd: path.join(OLLAMA_LIB_DIR, 'vulkan'),
  eyesDevice: 'Vulkan1', // AMD Radeon 780M iGPU (0 MiB RTX 4060 VRAM)
  eyesManifest: path.join(OLLAMA_MODELS_DIR, 'manifests', 'hf.co', 'LiquidAI', 'LFM3-VL-2B-GGUF', 'Q8_0'),
  eyesBlobsDir: path.join(OLLAMA_MODELS_DIR, 'blobs'),
  eyesModel: '',
  eyesMmproj: '',
  eyesPort: 8768,
  eyesCtx: 8192,
  eyesIdleMin: 2,
});

const START_TIMEOUT_MS = 60000;
const DEFAULT_VISION_PROMPT = [
  'Analyze the provided image(s) carefully and factually.',
  'Transcribe EVERY visible text, number, UI label, benchmark, code line, watermark, or handle verbatim.',
  'If multiple frames are provided, describe them chronologically noting scene changes, text overlays, and endings.',
  'Output dense, structured facts in concise bullet points. Do not invent anything not visible.',
].join(' ');

let child = null;
let ready = null;
let last = { ok: false, error: 'не запускались', device: DEFAULTS.eyesDevice, port: DEFAULTS.eyesPort };
let restarts = [];
let idleTimer = null;
let stopping = false;

const opt = (cfg, k) => (cfg && cfg[k] !== undefined && cfg[k] !== '' ? cfg[k] : DEFAULTS[k]);
const url = (cfg) => `http://127.0.0.1:${opt(cfg, 'eyesPort')}`;

/** Resolve model + mmproj GGUF paths either from explicit config or from Ollama's LFM3-VL-2B manifest. */
function resolveFiles(cfg = {}) {
  const server = opt(cfg, 'eyesServer');
  const cwd = opt(cfg, 'eyesCwd');
  let model = cfg?.eyesModel || '';
  let mmproj = cfg?.eyesMmproj || '';
  if (!model || !mmproj) {
    const manifestPath = opt(cfg, 'eyesManifest');
    const blobsDir = opt(cfg, 'eyesBlobsDir');
    try {
      const m = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      const layers = Array.isArray(m.layers) ? m.layers : [];
      const modelLayer = layers.find((l) => l.mediaType === 'application/vnd.ollama.image.model');
      const projLayer = layers.find((l) => l.mediaType === 'application/vnd.ollama.image.projector');
      const digestPath = (d) => (d ? path.join(blobsDir, String(d).replace(':', '-')) : '');
      if (!model && modelLayer?.digest) model = digestPath(modelLayer.digest);
      if (!mmproj && projLayer?.digest) mmproj = digestPath(projLayer.digest);
    } catch {
      // manifest missing or unreadable — handled by missing()
    }
  }
  return { server, cwd, model, mmproj };
}

function missing(cfg = {}) {
  const { server, cwd, model, mmproj } = resolveFiles(cfg);
  return [server, cwd, model, mmproj].filter((p) => !p || !fs.existsSync(p));
}

function available(cfg = {}) {
  if (cfg?.eyesEnabled === false) return false;
  return missing(cfg).length === 0;
}

async function healthy(cfg = {}) {
  try {
    const r = await fetch(`${url(cfg)}/health`, { signal: AbortSignal.timeout(1500) });
    return r.ok;
  } catch {
    return false;
  }
}

function armIdle(cfg = {}) {
  clearTimeout(idleTimer);
  const min = Number(opt(cfg, 'eyesIdleMin'));
  if (min > 0) {
    idleTimer = setTimeout(() => stop('idle'), min * 60000);
    idleTimer.unref?.();
  }
}

/** Start her eyes if not running; resolves true when /health responds. */
function ensure(cfg = {}) {
  armIdle(cfg);
  if (ready) return ready;
  if (cfg?.eyesEnabled === false) {
    last = { ok: false, error: 'глаза выключены в настройках', device: opt(cfg, 'eyesDevice'), port: opt(cfg, 'eyesPort') };
    return Promise.resolve(false);
  }
  const files = resolveFiles(cfg);
  const gone = missing(cfg);
  if (gone.length) {
    last = { ok: false, error: `нет файлов глаз: ${gone.join(', ')}`, device: opt(cfg, 'eyesDevice'), port: opt(cfg, 'eyesPort') };
    return Promise.resolve(false);
  }
  stopping = false;
  const device = String(opt(cfg, 'eyesDevice'));
  const port = Number(opt(cfg, 'eyesPort'));
  const ctx = Number(opt(cfg, 'eyesCtx'));
  const args = [
    '-m', files.model,
    '--mmproj', files.mmproj,
    '--device', device,
    '--fit', 'off',
    '--jinja',
    '-c', String(ctx),
    '-ngl', '99',
    '--cache-type-k', 'q8_0',
    '--cache-type-v', 'q8_0',
    '--flash-attn', 'on',
    '--reasoning-budget', '0',
    '-lm', 'none', // avoid keeping a duplicate ~2.5 GB mmap copy of Vulkan1 weights in Windows RAM
    '--host', '127.0.0.1',
    '--port', String(port),
    '--no-webui',
  ];
  const proc = spawn(files.server, args, { cwd: files.cwd, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
  child = proc;
  let tail = '';
  proc.stderr.on('data', (d) => { tail = (tail + d).slice(-2000); });
  ready = new Promise((resolve) => {
    const t0 = Date.now();
    const poll = async () => {
      if (child !== proc) return resolve(false);
      if (await healthy(cfg)) {
        last = { ok: true, port, device, loadMs: Date.now() - t0 };
        return resolve(true);
      }
      if (Date.now() - t0 > START_TIMEOUT_MS) {
        last = { ok: false, port, device, error: 'глаза не поднялись за 60 с' };
        return resolve(false);
      }
      setTimeout(poll, 350);
    };
    poll();
    proc.on('exit', (code) => {
      if (child === proc) { child = null; ready = null; }
      if (stopping) return resolve(false);
      last = { ok: false, port, device, error: `глаза остановились (${code}) ${tail.replace(/\s+/g, ' ').slice(-300)}`.trim() };
      console.warn('[capri] eyes:', last.error);
      const now = Date.now();
      restarts = restarts.filter((t) => now - t < 60000);
      if (restarts.length < 3) { restarts.push(now); setTimeout(() => ensure(cfg), 2000); }
      resolve(false);
    });
  });
  return ready;
}

function stop(reason = 'manual') {
  clearTimeout(idleTimer);
  idleTimer = null;
  stopping = true;
  const proc = child;
  child = null;
  ready = null;
  if (proc) {
    try { proc.kill(); } catch {}
    last = { ...last, ok: false, sleeping: reason };
  }
}

/**
 * Put LFM3-VL-2B (Vulkan1) to sleep before loading a heavy CUDA brain (Qwen4 / Gemma 26B / Inkling)
 * or training/ComfyUI so Windows virtual commit and system RAM stay clean.
 * Safe no-op when eyes are not running.
 */
async function sleepForHeavyBrain(reason = 'heavy-brain', waitMs = 600) {
  if (!child && !ready) return false;
  stop(reason);
  if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
  return true;
}

function toDataUrl(img) {
  if (img && typeof img === 'object' && !Buffer.isBuffer(img)) {
    const raw = img.url || img.dataUrl || img.dataBase64 || img.data || img.base64 || '';
    const explicitMime = typeof img.mime === 'string' && img.mime.startsWith('image/') ? img.mime : '';
    if (typeof raw === 'string' && /^data:image\//i.test(raw.trim())) return raw.trim();
    const cleaned = String(raw || '').replace(/^data:[^;]+;base64,/i, '').replace(/\s+/g, '');
    if (!cleaned) return '';
    const mime = explicitMime || (cleaned.startsWith('iVBOR') ? 'image/png' : cleaned.startsWith('UklGR') ? 'image/webp' : 'image/jpeg');
    return `data:${mime};base64,${cleaned}`;
  }
  if (typeof img === 'string' && /^data:image\//i.test(img.trim())) return img.trim();
  const b64 = (Buffer.isBuffer(img) ? img.toString('base64') : String(img || '')).replace(/^data:[^;]+;base64,/i, '').replace(/\s+/g, '');
  if (!b64) return '';
  const mime = b64.startsWith('iVBOR') ? 'image/png' : b64.startsWith('UklGR') ? 'image/webp' : 'image/jpeg';
  return `data:${mime};base64,${b64}`;
}

/** Inspect 1..12 images/video frames with LFM3-VL-2B on Radeon 780M and return a concise factual report. */
async function describeImages(images, prompt = '', { cfg = {}, maxTokens = 650, timeoutMs = 90000, signal } = {}) {
  const urls = (Array.isArray(images) ? images : [images]).filter(Boolean).map(toDataUrl).filter(Boolean);
  if (!urls.length) return { text: '', timings: null };
  if (!(await ensure(cfg))) throw new Error(`eyes: ${last.error || 'недоступны'}`);
  const content = urls.map((dataUrl) => ({ type: 'image_url', image_url: { url: dataUrl } }));
  const task = String(prompt || '').trim();
  const finalPrompt = task
    ? `${DEFAULT_VISION_PROMPT}\n\nUser question / focus: ${task}`
    : DEFAULT_VISION_PROMPT;
  content.push({ type: 'text', text: finalPrompt });
  const reqSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
  const res = await fetch(`${url(cfg)}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'lfm3-vl-2b',
      messages: [{ role: 'user', content }],
      max_tokens: maxTokens,
      temperature: 0.1,
      chat_template_kwargs: { enable_thinking: false },
    }),
    signal: reqSignal,
  });
  armIdle(cfg);
  if (!res.ok) throw new Error(`eyes: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
  const j = await res.json();
  const text = String(j.choices?.[0]?.message?.content || '').trim();
  return { text, timings: j.timings || null, device: last.device, port: last.port };
}

const status = () => ({ ...last, running: Boolean(child) });

module.exports = {
  DEFAULTS,
  DEFAULT_VISION_PROMPT,
  resolveFiles,
  missing,
  available,
  ensure,
  stop,
  sleepForHeavyBrain,
  describeImages,
  status,
  url,
  toDataUrl,
};
