'use strict';

// Live Call Engine for ALTAI:RE (PC Electron + Android Xiaomi HyperOS):
// - Runs inside any existing chat (start/re-enter/end with full shared history & context).
// - Maintains an 8-frame rolling ring buffer for phone camera or PC window share (deduped, sent only on turns).
// - Separates pure voice banter (prompter + .md transcript only) from tool/agent work (both chat feed + transcript).
// - Persists .md transcripts with strict privacy boundaries:
//     general  -> chat artifact card (/files/<id>) + Obsidian Сырьё/Чаты/Звонки/
//     private / 18+ -> encrypted branch Vault ONLY (never plain disk / never Obsidian)
//     ephemeral -> memory only (nothing written to disk)

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { scopeOf } = require('./turn-scope');

const MAX_FRAMES = 8;
const MAX_FRAME_BYTES = 2 * 1024 * 1024;
const MAX_SESSIONS = 32;
const DEFAULT_FRAME_INTERVAL_SEC = 7;

const MULTI_FRAME_HINT_RE = /(?:динамик|изменил|происходит|по\s+шагам|шаг\s+за\s+шагом|последни[ех]\s+кадр|видео|последи|проследи|показываю|что\s+тут\s+было)/i;

function pad2(n) {
  return String(n).padStart(2, '0');
}

function fmtClock(ts) {
  const d = new Date(ts);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function fmtClockSec(ts) {
  const d = new Date(ts);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

function fmtDuration(sec) {
  const s = Math.max(0, Math.round(sec));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${pad2(m)}:${pad2(rem)}`;
}

function fmtFileStamp(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}_${pad2(d.getHours())}-${pad2(d.getMinutes())}`;
}

/** Decide whether a voice turn belongs in the main chat feed as well as the .md transcript. */
function classifyTurnVisibility({ tools = [], artifacts = [], image = null, connectors = [], isAgent = false, links = [] } = {}) {
  const hasTools = Array.isArray(tools) && tools.length > 0;
  const hasArtifacts = Array.isArray(artifacts) && artifacts.length > 0;
  const hasConnectors = Array.isArray(connectors) && connectors.length > 0;
  const hasLinks = Array.isArray(links) && links.length > 0;
  return Boolean(hasTools || hasArtifacts || image || hasConnectors || isAgent || hasLinks);
}

/** Build a clean Russian Markdown transcript for a finished (or active) voice call session. */
function buildTranscriptMarkdown(session) {
  const started = session.startedAt || Date.now();
  const ended = session.endedAt || Date.now();
  const durSec = Math.max(0, Math.round((ended - started) / 1000));
  const modelsUsed = [...new Set(session.turns.map((t) => t.model).filter(Boolean))];
  const toolTurns = session.turns.filter((t) => t.showInChat).length;

  const lines = [
    '---',
    'type: voice-call-transcript',
    `call_id: ${session.id}`,
    ...(session.chatId ? [`chat_id: ${session.chatId}`] : []),
    `date: ${new Date(started).toISOString().slice(0, 10)}`,
    `started_at: ${new Date(started).toISOString()}`,
    `ended_at: ${new Date(ended).toISOString()}`,
    `duration_sec: ${durSec}`,
    `branch: ${session.branch}`,
    `turns: ${session.turns.length}`,
    `tool_turns: ${toolTurns}`,
    ...(modelsUsed.length ? [`models: [${modelsUsed.join(', ')}]`] : []),
    '---',
    '',
    `# Голосовой звонок · ${new Date(started).toISOString().slice(0, 10)} ${fmtClock(started)}`,
    '',
    `- **Длительность:** ${fmtDuration(durSec)} · **Реплик:** ${session.turns.length} · **С инструментами:** ${toolTurns}`,
    ...(modelsUsed.length ? [`- **Модели:** ${modelsUsed.join(', ')}`] : []),
    ...(session.totalFrames > 0 ? [`- **Кадры камеры/экрана:** получено ${session.totalFrames}`] : []),
    '',
    '---',
    '',
  ];

  if (!session.turns.length) {
    lines.push('_Реплик за звонок не было._', '');
    return lines.join('\n');
  }

  for (const t of session.turns) {
    const time = fmtClockSec(t.ts || started);
    if (t.userText) {
      const frameNote = t.hadFrames > 0 ? ` _[кадры: ${t.hadFrames}]_` : '';
      lines.push(`**[${time}] Вы:** ${t.userText}${frameNote}`, '');
    }
    const meta = [];
    if (t.model) meta.push(t.model);
    if (t.preset) meta.push(`голос:${t.preset}`);
    if (t.reaction) meta.push(`реакция:${t.reaction}`);
    if (t.tools?.length) meta.push(`инструменты: ${t.tools.join(', ')}`);
    if (t.interrupted) meta.push('прервано');
    const metaStr = meta.length ? ` _(${meta.join(' · ')})_` : '';
    const answerText = t.assistantText || (t.interrupted ? '…' : '');
    if (answerText || meta.length) {
      lines.push(`**[${time}] Альтаир${metaStr}:** ${answerText}`, '');
    }
  }

  return lines.join('\n');
}

class CallEngine {
  constructor(opts = {}) {
    this.sessions = new Map();
    this.artifactsDir = opts.artifactsDir || null;
    this.registerArtifact = opts.registerArtifact || null;
    this.notesDir = opts.notesDir || null;
    this.savePrivateVault = opts.savePrivateVault || null;
    this.onGeneralCheckpoint = opts.onGeneralCheckpoint || null;
  }

  pruneOld() {
    if (this.sessions.size < MAX_SESSIONS) return;
    const ended = [...this.sessions.values()]
      .filter((s) => s.endedAt)
      .sort((a, b) => a.endedAt - b.endedAt);
    while (this.sessions.size >= MAX_SESSIONS && ended.length) {
      const oldest = ended.shift();
      this.sessions.delete(oldest.id);
    }
  }

  start({
    chatId = '',
    mode = 'chat',
    privateMode = false,
    ephemeral = false,
    model = 'auto',
    effort = null,
    speed = 1.0,
    source = 'desktop',
    history = [],
  } = {}) {
    this.pruneOld();
    const id = `call-${crypto.randomUUID().slice(0, 12)}`;
    const scope = scopeOf({ localMode: mode, privateMode: Boolean(privateMode) });
    const now = Date.now();
    const stamp = fmtFileStamp(now);
    const filename = `Звонок_${stamp}_${id.slice(-6)}.md`;
    const session = {
      id,
      chatId: String(chatId || '').trim(),
      mode: String(mode || 'chat'),
      branch: scope.branch,
      privateMode: Boolean(privateMode),
      ephemeral: Boolean(ephemeral),
      isolated: Boolean(ephemeral || privateMode || scope.branch !== 'general'),
      model: String(model || 'auto'),
      effort: effort ?? 'none',
      speed: clampSpeed(speed),
      source: String(source || 'desktop'),
      filename,
      artifact: null,
      obsidianPath: null,
      vaultFile: null,
      speakerMuted: false,
      micMuted: false,
      cameraOn: false,
      frameIntervalSec: DEFAULT_FRAME_INTERVAL_SEC,
      startedAt: now,
      endedAt: null,
      frames: [],
      totalFrames: 0,
      turns: [],
      history: Array.isArray(history)
        ? history
          .filter((r) => r && ['user', 'assistant'].includes(r.role) && typeof r.content === 'string')
          .map(({ role, content }) => ({ role, content }))
        : [],
      activeTurnAbort: null,
      activeVoiceStream: null,
      activeTurnIndex: -1,
    };
    this.sessions.set(id, session);
    return {
      ok: true,
      callId: id,
      startedAt: now,
      branch: session.branch,
      isolated: session.isolated,
      frameIntervalSec: session.frameIntervalSec,
      speed: session.speed,
      marker: `Начат голосовой звонок · ${fmtClock(now)}`,
    };
  }

  get(callId) {
    return this.sessions.get(String(callId || '')) || null;
  }

  updateControls(callId, patch = {}) {
    const s = this.get(callId);
    if (!s || s.endedAt) return null;
    if (patch.model !== undefined) s.model = String(patch.model || 'auto');
    if (patch.effort !== undefined) s.effort = patch.effort;
    if (patch.speed !== undefined) s.speed = clampSpeed(patch.speed);
    if (patch.speakerMuted !== undefined) s.speakerMuted = Boolean(patch.speakerMuted);
    if (patch.micMuted !== undefined) s.micMuted = Boolean(patch.micMuted);
    if (patch.cameraOn !== undefined) {
      s.cameraOn = Boolean(patch.cameraOn);
      if (!s.cameraOn) s.frames = [];
    }
    return this.snapshot(s);
  }

  snapshot(s) {
    if (!s) return null;
    return {
      callId: s.id,
      chatId: s.chatId,
      active: !s.endedAt,
      branch: s.branch,
      isolated: s.isolated,
      model: s.model,
      effort: s.effort,
      speed: s.speed,
      speakerMuted: s.speakerMuted,
      micMuted: s.micMuted,
      cameraOn: s.cameraOn,
      startedAt: s.startedAt,
      endedAt: s.endedAt,
      durationSec: Math.max(0, Math.round(((s.endedAt || Date.now()) - s.startedAt) / 1000)),
      framesBuffered: s.frames.length,
      turnsCount: s.turns.length,
      toolTurnsCount: s.turns.filter((t) => t.showInChat).length,
    };
  }

  pushFrame(callId, { dataBase64, mime = 'image/jpeg', source = 'camera', label = '', ts = Date.now() } = {}) {
    const s = this.get(callId);
    if (!s || s.endedAt) return { ok: false, error: 'Звонок не найден или завершён.' };
    const cleanB64 = String(dataBase64 || '').replace(/^data:[^;]+;base64,/, '').trim();
    if (!cleanB64) return { ok: false, error: 'Пустой кадр.' };
    const approxBytes = Math.floor((cleanB64.length * 3) / 4);
    if (approxBytes > MAX_FRAME_BYTES) return { ok: false, error: 'Кадр больше 2 МБ.' };

    const hash = crypto.createHash('sha1').update(cleanB64).digest('hex').slice(0, 16);
    const last = s.frames[s.frames.length - 1];
    if (last && last.hash === hash) {
      last.ts = ts;
      return { ok: true, count: s.frames.length, deduplicated: true };
    }
    s.cameraOn = true;
    s.totalFrames += 1;
    s.frames.push({
      id: `f-${s.totalFrames}`,
      ts,
      source: String(source || 'camera'),
      label: String(label || '').slice(0, 80),
      mime: /^image\/(jpeg|jpg|png|webp)$/i.test(mime) ? mime : 'image/jpeg',
      hash,
      dataBase64: cleanB64,
    });
    while (s.frames.length > MAX_FRAMES) s.frames.shift();
    return { ok: true, count: s.frames.length, deduplicated: false };
  }

  /** Select 1 fresh frame (or up to 4 recent frames for sequence/dynamic questions) for a live turn. */
  selectFramesForTurn(callId, { userText = '', includeHistory = false, maxFrames = 4 } = {}) {
    const s = this.get(callId);
    if (!s || !s.frames.length) return [];
    const wantMulti = includeHistory || MULTI_FRAME_HINT_RE.test(String(userText || ''));
    const count = wantMulti ? Math.min(maxFrames, s.frames.length) : 1;
    return s.frames.slice(-count).map((f) => ({
      dataBase64: f.dataBase64,
      mime: f.mime,
      ts: f.ts,
      label: f.label,
      source: f.source,
    }));
  }

  attachActiveTurn(callId, abortController, voiceStream) {
    const s = this.get(callId);
    if (!s || s.endedAt) return;
    // Barge-in: abort any previous in-flight turn before starting the new one
    if (s.activeVoiceStream) try { s.activeVoiceStream.abort(); } catch {}
    if (s.activeTurnAbort) try { s.activeTurnAbort.abort(); } catch {}
    s.activeTurnAbort = abortController;
    s.activeVoiceStream = voiceStream;
  }

  clearActiveTurn(callId, abortController) {
    const s = this.get(callId);
    if (!s) return;
    if (!abortController || s.activeTurnAbort === abortController) {
      s.activeTurnAbort = null;
      s.activeVoiceStream = null;
    }
  }

  /** Barge-in: immediately stop current TTS playback/synth and abort in-flight turn. */
  interrupt(callId) {
    const s = this.get(callId);
    if (!s || s.endedAt) return { ok: false, error: 'Звонок не активен.' };
    const hadActive = Boolean(s.activeVoiceStream || s.activeTurnAbort);
    if (s.activeVoiceStream) try { s.activeVoiceStream.abort(); } catch {}
    if (s.activeTurnAbort) try { s.activeTurnAbort.abort(); } catch {}
    s.activeVoiceStream = null;
    s.activeTurnAbort = null;
    return { ok: true, interrupted: hadActive };
  }

  recordTurn(callId, turn = {}) {
    const s = this.get(callId);
    if (!s) return null;
    const showInChat = classifyTurnVisibility({
      tools: turn.tools,
      artifacts: turn.artifacts,
      image: turn.image,
      connectors: turn.connectors,
      isAgent: turn.isAgent,
      links: turn.links,
    });
    const entry = {
      ts: turn.ts || Date.now(),
      userText: String(turn.userText || '').trim(),
      assistantText: String(turn.assistantText || '').trim(),
      model: turn.model || s.model || 'auto',
      effort: turn.effort ?? s.effort ?? null,
      preset: turn.preset || null,
      reaction: turn.reaction || null,
      tools: Array.isArray(turn.tools) ? turn.tools : [],
      artifacts: Array.isArray(turn.artifacts) ? turn.artifacts : [],
      image: turn.image || null,
      connectors: Array.isArray(turn.connectors) ? turn.connectors : [],
      interrupted: Boolean(turn.interrupted),
      hadFrames: Number(turn.hadFrames) || 0,
      showInChat,
    };
    s.turns.push(entry);
    if (entry.userText) s.history.push({ role: 'user', content: entry.userText });
    if (entry.assistantText) s.history.push({ role: 'assistant', content: entry.assistantText });
    // Crash-safe incremental checkpoint for general calls: overwrite the same .md in artifacts + Obsidian
    // after every turn so even a hard kill/Ctrl+C/crash never loses completed turns.
    if (!s.ephemeral && !s.isolated && s.branch === 'general' && !s.privateMode) {
      this._persistGeneralSync(s);
    }
    return entry;
  }

  activeSessions({ source = null } = {}) {
    const out = [];
    for (const s of this.sessions.values()) {
      if (s.endedAt) continue;
      if (source && s.source !== source) continue;
      out.push(s);
    }
    return out;
  }

  _persistGeneralSync(s, overrides = {}) {
    if (!s || s.ephemeral || s.turns.length === 0) return { artifact: null, obsidianPath: null };
    if (s.branch === 'private' || s.branch === 'nsfw' || s.privateMode) return { artifact: null, obsidianPath: null };
    const markdown = buildTranscriptMarkdown(s);
    const filename = s.filename || `Звонок_${fmtFileStamp(s.startedAt)}_${s.id.slice(-6)}.md`;
    const artDir = typeof this.artifactsDir === 'function' ? this.artifactsDir() : this.artifactsDir;
    const reg = overrides.registerArtifact || this.registerArtifact;
    if (artDir) {
      try {
        const callArtDir = path.join(artDir, 'calls');
        fs.mkdirSync(callArtDir, { recursive: true });
        const absArt = path.join(callArtDir, filename);
        fs.writeFileSync(absArt, markdown, 'utf8');
        if (!s.artifact && typeof reg === 'function') {
          s.artifact = reg(absArt, { name: filename, kind: 'doc' });
        }
      } catch (err) {
        console.warn('[altair] call artifact save failed:', err?.message || err);
      }
    }

    const nDir = typeof this.notesDir === 'function' ? this.notesDir() : this.notesDir;
    if (nDir) {
      try {
        const obsDir = path.join(nDir, 'Сырьё', 'Чаты', 'Звонки');
        fs.mkdirSync(obsDir, { recursive: true });
        const absObs = path.join(obsDir, filename);
        fs.writeFileSync(absObs, markdown, 'utf8');
        s.obsidianPath = absObs;
      } catch (err) {
        console.warn('[altair] call obsidian save failed:', err?.message || err);
      }
    }
    if (!s.endedAt && typeof this.onGeneralCheckpoint === 'function') {
      try {
        this.onGeneralCheckpoint(s, { filename, artifact: s.artifact, obsidianPath: s.obsidianPath });
      } catch (err) {
        console.warn('[altair] call checkpoint hook failed:', err?.message || err);
      }
    }
    return { artifact: s.artifact, obsidianPath: s.obsidianPath, markdown };
  }

  /** Synchronous finalization for reload / window-close / will-quit so nothing is lost before teardown. */
  endSync(callId, overrides = {}) {
    const s = this.get(callId);
    if (!s) return { ok: false, error: 'Звонок не найден.' };
    if (s.endedAt) return { ok: true, alreadyEnded: true, ...this.snapshot(s) };

    this.interrupt(callId);
    s.endedAt = Date.now();
    s.frames = []; // release frame buffers immediately
    const markdown = buildTranscriptMarkdown(s);
    const stamp = fmtFileStamp(s.startedAt);
    const filename = s.filename || `Звонок_${stamp}_${s.id.slice(-6)}.md`;
    const durationSec = Math.max(0, Math.round((s.endedAt - s.startedAt) / 1000));
    const marker = `Звонок завершён · ${fmtDuration(durationSec)}`;

    let pendingVaultPromise = null;
    if (!s.ephemeral && s.turns.length > 0) {
      if (s.branch === 'private' || s.branch === 'nsfw' || s.privateMode) {
        // Strict privacy: encrypted branch Vault ONLY — never plain artifacts or Obsidian.
        const saveVault = overrides.savePrivateVault || this.savePrivateVault;
        if (typeof saveVault === 'function') {
          try {
            const res = saveVault({
              branch: s.branch === 'nsfw' ? 'nsfw' : 'private',
              title: `Звонок ${stamp}`,
              markdown,
              callId: s.id,
            });
            if (res && typeof res.then === 'function') {
              pendingVaultPromise = res
                .then((resolved) => {
                  s.vaultFile = typeof resolved === 'string' ? resolved : (resolved?.file || null);
                  return s.vaultFile;
                })
                .catch((err) => {
                  console.warn('[altair] call vault transcript save failed:', err?.message || err);
                  return null;
                });
            } else {
              s.vaultFile = typeof res === 'string' ? res : (res?.file || null);
            }
          } catch (err) {
            console.warn('[altair] call vault transcript save failed:', err?.message || err);
          }
        }
      } else {
        this._persistGeneralSync(s, overrides);
      }
    }

    const result = {
      ok: true,
      ...this.snapshot(s),
      marker,
      filename,
      artifact: s.artifact,
      obsidianPath: s.obsidianPath,
      vaultFile: s.vaultFile,
      markdown,
    };
    if (pendingVaultPromise) {
      Object.defineProperty(result, '_vaultPromise', { value: pendingVaultPromise, enumerable: false });
    }
    return result;
  }

  async end(callId, overrides = {}) {
    const res = this.endSync(callId, overrides);
    if (res && res._vaultPromise) {
      res.vaultFile = await res._vaultPromise;
    }
    return res;
  }
}

function clampSpeed(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 1.0;
  return Math.max(0.75, Math.min(2.0, Math.round(n * 20) / 20));
}

module.exports = {
  CallEngine,
  MAX_FRAMES,
  DEFAULT_FRAME_INTERVAL_SEC,
  classifyTurnVisibility,
  buildTranscriptMarkdown,
  clampSpeed,
};
