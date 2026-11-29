'use strict';

const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');

const DEFAULT_DOWNLOADS_DIR = 'D:\\Capri\\downloads';
const MAX_DOWNLOAD_BYTES = 150 * 1024 * 1024;
const MAX_BATCH_URLS = 12;
const DOWNLOAD_TIMEOUT_MS = 60000;

const EXEC_EXTS = new Set([
  '.exe', '.msi', '.msix', '.bat', '.cmd', '.ps1', '.psm1', '.vbs', '.vbe',
  '.js', '.jse', '.wsf', '.wsh', '.scr', '.dll', '.com', '.jar', '.hta',
  '.reg', '.lnk', '.cpl', '.pif',
]);

const MIME_EXT = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/svg+xml': '.svg',
  'image/bmp': '.bmp',
  'video/mp4': '.mp4',
  'video/webm': '.webm',
  'video/quicktime': '.mov',
  'video/x-matroska': '.mkv',
  'video/x-msvideo': '.avi',
  'audio/mpeg': '.mp3',
  'audio/ogg': '.ogg',
  'audio/wav': '.wav',
  'audio/flac': '.flac',
  'application/pdf': '.pdf',
  'application/zip': '.zip',
  'application/x-7z-compressed': '.7z',
  'application/x-rar-compressed': '.rar',
};

const FORMAT_QUERY_EXT = { jpg: '.jpg', jpeg: '.jpg', png: '.png', webp: '.webp', gif: '.gif', mp4: '.mp4', webm: '.webm' };

/** Reject localhost, loopback, .local/.onion, and private/link-local IPv4/IPv6 ranges. */
function isUnsafeHost(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.onion')) {
    return true;
  }
  const ipVer = net.isIP(host);
  if (ipVer === 4) {
    const [a, b] = host.split('.').map(Number);
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  if (ipVer === 6) {
    if (host === '::1' || host === '::' || host.startsWith('fe80:') || host.startsWith('fc') || host.startsWith('fd')) return true;
  }
  return false;
}

function sanitizeFilename(raw, fallback = 'download.bin') {
  const clean = path.basename(String(raw || '').split('?')[0].split('#')[0])
    .replace(/[<>:"/\\|?*\x00-\x1f]+/g, '_')
    .replace(/^\.+|\.+$/g, '')
    .trim();
  if (!clean || clean === '.' || clean === '..') return fallback;
  return clean.slice(0, 120);
}

function filenameFromHeaders(headers, parsedUrl) {
  const disp = String(headers?.get?.('content-disposition') || '');
  const star = disp.match(/filename\*\s*=\s*(?:utf-8''|UTF-8'')([^;]+)/i);
  if (star?.[1]) {
    try { return sanitizeFilename(decodeURIComponent(star[1].replace(/^["']|["']$/g, ''))); } catch {}
  }
  const plain = disp.match(/filename\s*=\s*"([^"]+)"|filename\s*=\s*([^;\s]+)/i);
  if (plain?.[1] || plain?.[2]) {
    return sanitizeFilename((plain[1] || plain[2]).trim());
  }
  const fromPath = sanitizeFilename(decodeURIComponent(parsedUrl.pathname.split('/').pop() || ''), '');
  const qFmt = String(parsedUrl.searchParams?.get('format') || '').toLowerCase();
  const ctype = String(headers?.get?.('content-type') || '').split(';')[0].trim().toLowerCase();
  const extFromMime = MIME_EXT[ctype] || FORMAT_QUERY_EXT[qFmt] || '';
  if (fromPath && path.extname(fromPath)) return fromPath;
  if (fromPath && extFromMime) return `${fromPath}${extFromMime}`;
  return `file-${Date.now()}${extFromMime || '.bin'}`;
}

function uniqueDestPath(dir, name) {
  const ext = path.extname(name);
  const base = ext ? name.slice(0, -ext.length) : name;
  let candidate = path.join(dir, name);
  for (let i = 2; fs.existsSync(candidate); i += 1) {
    candidate = path.join(dir, `${base}-${i}${ext}`);
  }
  return candidate;
}

function isExecutableName(name) {
  return EXEC_EXTS.has(path.extname(String(name || '')).toLowerCase());
}

const VIDEO_PAGE_RE = /(?:youtube\.com\/(?:watch|shorts|live)|youtu\.be\/|tiktok\.com\/|instagram\.com\/(?:reel|p|tv)\/|x\.com\/[^/]+\/status\/|twitter\.com\/[^/]+\/status\/|vk\.com\/video|rutube\.ru\/video|twitch\.tv\/|vimeo\.com\/)/i;

async function confirmExecutableIfNeeded(name, host, rawUrl, askUser, reason) {
  if (!isExecutableName(name)) return '';
  if (typeof askUser !== 'function') return `${name}: исполняемый файл заблокирован без подтверждения пользователя`;
  const reply = await askUser(`${reason} ${name} с ${host}?\n${rawUrl}`);
  if (!/^(yes|да|ok|ок|confirm)$/i.test(String(reply || '').trim())) return `${name}: отменено пользователем`;
  return '';
}

function saveAndRegisterBuffer({ buf, fileName, mime, rawUrl, finalUrl, host, downloadsDir, registerArtifact }) {
  const dest = uniqueDestPath(downloadsDir, fileName);
  fs.writeFileSync(dest, buf);
  const artifact = typeof registerArtifact === 'function'
    ? registerArtifact(dest, { target: 'Скачано', domain: host })
    : null;
  return {
    url: rawUrl,
    finalUrl,
    path: dest,
    name: path.basename(dest),
    size: buf.byteLength,
    mime: mime || 'application/octet-stream',
    artifact,
  };
}

/**
 * Download one or more public http(s) files/media into `downloadsDir` and register artifacts.
 * Blocks local SSRF hosts, .onion URLs, silent HTML gates masquerading as files, and asks confirmation for executables.
 * Supports optional Camoufox session fallback (401/403/HTML gates) and yt-dlp fallback for video pages.
 */
async function downloadWebFiles({
  urls,
  pageUrl = '',
  downloadsDir = DEFAULT_DOWNLOADS_DIR,
  fetchImpl = fetch,
  browserFallback = null,
  ytDlpFallback = null,
  askUser = null,
  registerArtifact = null,
  maxBytes = MAX_DOWNLOAD_BYTES,
  maxBatch = MAX_BATCH_URLS,
  timeoutMs = DOWNLOAD_TIMEOUT_MS,
  progress = null,
} = {}) {
  const list = [...new Set([].concat(urls || []).map((u) => String(u || '').trim()).filter(Boolean))].slice(0, maxBatch);
  if (!list.length) return { ok: false, files: [], errors: ['Не переданы URL для скачивания.'] };

  fs.mkdirSync(downloadsDir, { recursive: true });
  const files = [];
  const errors = [];

  async function tryFallbacks(rawUrl, parsed, failureReason, allowYtDlp) {
    if (typeof browserFallback === 'function' && !VIDEO_PAGE_RE.test(parsed.href)) {
      try {
        const bf = await browserFallback(parsed.href, pageUrl);
        const bfMime = String(bf?.mime || '').split(';')[0].trim().toLowerCase();
        if (bf?.ok && bf.base64 && bfMime !== 'text/html' && bfMime !== 'application/xhtml+xml') {
          const bfParsed = (() => { try { return new URL(bf.finalUrl || parsed.href); } catch { return parsed; } })();
          if (['http:', 'https:'].includes(bfParsed.protocol) && !isUnsafeHost(bfParsed.hostname)) {
            const buf = Buffer.from(bf.base64, 'base64');
            if (buf.byteLength > 0 && buf.byteLength <= maxBytes) {
              const fakeHeaders = { get: (k) => (k === 'content-type' ? bfMime : '') };
              const fileName = filenameFromHeaders(fakeHeaders, bfParsed);
              const blocked = await confirmExecutableIfNeeded(fileName, bfParsed.hostname, rawUrl, askUser, 'Скачать исполняемый файл через браузер:');
              if (blocked) {
                errors.push(blocked);
                return true;
              }
              files.push(saveAndRegisterBuffer({
                buf,
                fileName,
                mime: bfMime,
                rawUrl,
                finalUrl: bfParsed.href,
                host: bfParsed.hostname,
                downloadsDir,
                registerArtifact,
              }));
              return true;
            }
          }
        }
      } catch {}
    }

    if (allowYtDlp && typeof ytDlpFallback === 'function') {
      try {
        const yd = await ytDlpFallback(parsed.href, { downloadsDir, maxBytes, progress });
        const ydPaths = yd?.ok ? (Array.isArray(yd.paths) ? yd.paths : (yd.path ? [yd.path] : [])) : [];
        let added = 0;
        for (const filePath of ydPaths) {
          if (!filePath || !fs.existsSync(filePath)) continue;
          const st = fs.statSync(filePath);
          const base = path.basename(filePath);
          if (!st.isFile() || st.size <= 0 || st.size > maxBytes || isExecutableName(base)) continue;
          const ext = path.extname(base).toLowerCase();
          const guessedMime = Object.entries(MIME_EXT).find(([, e]) => e === ext)?.[0] || yd?.mime || 'video/mp4';
          const artifact = typeof registerArtifact === 'function'
            ? registerArtifact(filePath, { target: 'Скачано', domain: parsed.hostname })
            : null;
          files.push({
            url: rawUrl,
            finalUrl: parsed.href,
            path: filePath,
            name: base,
            size: st.size,
            mime: guessedMime,
            artifact,
          });
          added += 1;
        }
        if (added > 0) return true;
      } catch (err) {
        if (err?.message) {
          errors.push(`${rawUrl}: ${failureReason} (${err.message})`);
          return true;
        }
      }
    }

    return false;
  }

  for (let i = 0; i < list.length; i += 1) {
    const rawUrl = list[i];
    let parsed;
    try {
      parsed = new URL(rawUrl);
    } catch {
      errors.push(`${rawUrl}: некорректный URL`);
      continue;
    }
    if (!['http:', 'https:'].includes(parsed.protocol)) {
      errors.push(`${rawUrl}: разрешены только http/https`);
      continue;
    }
    if (isUnsafeHost(parsed.hostname)) {
      errors.push(`${rawUrl}: локальные и .onion адреса через обычное скачивание запрещены`);
      continue;
    }

    const urlName = sanitizeFilename(parsed.pathname.split('/').pop() || '', '');
    const preBlocked = await confirmExecutableIfNeeded(urlName, parsed.hostname, rawUrl, askUser, 'Скачать исполняемый файл');
    if (preBlocked) {
      errors.push(preBlocked);
      continue;
    }

    progress?.({ phase: 'download', text: `Скачиваю ${i + 1}/${list.length} · ${urlName || parsed.hostname}` });
    let res;
    try {
      res = await fetchImpl(parsed.href, {
        redirect: 'follow',
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:128.0) Gecko/20100101 Firefox/128.0' },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      const msg = `${rawUrl}: ${err?.message || 'ошибка сети'}`;
      if (!await tryFallbacks(rawUrl, parsed, msg, VIDEO_PAGE_RE.test(parsed.href))) {
        errors.push(msg);
      }
      continue;
    }
    if (!res?.ok) {
      const status = Number(res?.status || 0);
      const msg = `${rawUrl}: HTTP ${status || 'ошибка'}`;
      const canFallback = status === 401 || status === 403 || status === 429 || VIDEO_PAGE_RE.test(parsed.href);
      if (!canFallback || !await tryFallbacks(rawUrl, parsed, msg, VIDEO_PAGE_RE.test(parsed.href))) {
        errors.push(msg);
      }
      continue;
    }

    let finalParsed = parsed;
    try {
      if (res.url) finalParsed = new URL(res.url);
    } catch {}
    if (!['http:', 'https:'].includes(finalParsed.protocol) || isUnsafeHost(finalParsed.hostname)) {
      errors.push(`${rawUrl}: редирект на запрещённый адрес`);
      continue;
    }

    const ctype = String(res.headers?.get?.('content-type') || '').split(';')[0].trim().toLowerCase();
    if (ctype === 'text/html' || ctype === 'application/xhtml+xml') {
      const msg = `${rawUrl}: сервер вернул HTML-страницу вместо файла (возможно, капча или нужна прямая ссылка на медиа)`;
      const extLower = path.extname(urlName).toLowerCase();
      const looksLikeDirectImage = ['.jpg', '.jpeg', '.png', '.webp', '.gif', '.bmp', '.svg'].includes(extLower);
      if (!await tryFallbacks(rawUrl, finalParsed, msg, !looksLikeDirectImage)) {
        errors.push(msg);
      }
      continue;
    }

    const len = Number(res.headers?.get?.('content-length') || 0);
    if (len > maxBytes) {
      errors.push(`${rawUrl}: файл больше лимита ${(maxBytes / (1024 * 1024)).toFixed(0)} МБ`);
      continue;
    }

    const fileName = filenameFromHeaders(res.headers, finalParsed);
    if (isExecutableName(fileName) && !isExecutableName(urlName)) {
      const blocked = await confirmExecutableIfNeeded(fileName, finalParsed.hostname, rawUrl, askUser, 'Сервер отдаёт исполняемый файл');
      if (blocked) {
        errors.push(blocked);
        continue;
      }
    }

    let buf;
    try {
      if (res.body && typeof res.body.getReader === 'function') {
        const reader = res.body.getReader();
        const chunks = [];
        let total = 0;
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > maxBytes) {
            await reader.cancel().catch(() => {});
            throw new Error(`превышен лимит ${(maxBytes / (1024 * 1024)).toFixed(0)} МБ`);
          }
          chunks.push(Buffer.from(value));
        }
        buf = Buffer.concat(chunks, total);
      } else {
        buf = Buffer.from(await res.arrayBuffer());
        if (buf.byteLength > maxBytes) throw new Error(`превышен лимит ${(maxBytes / (1024 * 1024)).toFixed(0)} МБ`);
      }
    } catch (err) {
      errors.push(`${rawUrl}: ${err?.message || 'ошибка чтения потока'}`);
      continue;
    }

    if (!buf.byteLength) {
      errors.push(`${rawUrl}: пустой файл`);
      continue;
    }

    files.push(saveAndRegisterBuffer({
      buf,
      fileName,
      mime: ctype,
      rawUrl,
      finalUrl: finalParsed.href,
      host: finalParsed.hostname,
      downloadsDir,
      registerArtifact,
    }));
  }

  return {
    ok: files.length > 0,
    files,
    errors,
  };
}

module.exports = {
  DEFAULT_DOWNLOADS_DIR,
  MAX_DOWNLOAD_BYTES,
  MAX_BATCH_URLS,
  EXEC_EXTS,
  isUnsafeHost,
  isExecutableName,
  sanitizeFilename,
  filenameFromHeaders,
  downloadWebFiles,
};
