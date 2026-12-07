// Desktop Live Call Controller for ALTAI:RE (Stage 2):
// - Antigravity-style focus prompter card (only current live utterance, collapsible, speed picker 0.75x..1.75x)
// - Alchemical Morphing Contour Equalizer (call-orb.js) driven by real WebAudio AnalyserNode amplitude
// - Hands-free continuous mic (reusing listen.js Segmenter + GigaAM Ears) with automatic voice barge-in
// - Gapless streamed MP3 sentence playback with preservesPitch speed control
// - Gemini-style "Share Window / Screen" picker (desktopCapturer) with 7s rolling frame capture
// - Floating taskbar mini-pill sync when chatsWin blurs/minimizes

import { createAlchemicalOrb, GLYPH_CATALOG, presetToGlyph } from './call-orb.js';
import { encodeWav, resample, Segmenter } from './listen.js';

const RATE = 16000;
const FRAME_INTERVAL_MS = 7000;
const BARGE_IN_MS = 280;
const SPEED_STOPS = [0.75, 1.0, 1.25, 1.5, 1.75];

function fmtClock(sec) {
  const s = Math.max(0, Math.floor(sec));
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

export function initDesktopLiveCall({
  host,
  getChatContext,
  appendDivider,
  onLiveActivityStep,
  appendToolTurn,
  appendTranscriptCard,
  openMarkdownPreview,
}) {
  const triggerBtn = document.querySelector('.call-trigger-btn');
  const screenBtn = document.querySelector('.call-screen-btn');
  const shareChip = document.querySelector('.call-share-chip');
  const shareChipIcon = document.querySelector('.call-share-chip__icon');
  const shareChipName = document.querySelector('.call-share-chip__name');
  const shareChipClose = document.querySelector('.call-share-chip__close');

  const card = document.querySelector('.call-card');
  const orbCanvas = document.querySelector('.call-card__orb');
  const speakerEl = document.querySelector('.call-card__speaker');
  const timerEl = document.querySelector('.call-card__timer');
  const glyphTagEl = document.querySelector('.call-card__glyph-tag');
  const captionEl = document.querySelector('.call-card__caption');

  const btnMic = document.querySelector('.call-ctrl-mic');
  const btnSpk = document.querySelector('.call-ctrl-spk');
  const btnSpeed = document.querySelector('.call-speed-btn');
  const speedPop = document.querySelector('.call-speed-pop');
  const speedValEl = document.querySelector('.call-speed-pop__val');
  const btnCollapse = document.querySelector('.call-ctrl-collapse');
  const btnEnd = document.querySelector('.call-end-btn');

  const pickerBackdrop = document.querySelector('.call-picker-backdrop');
  const pickerGrid = document.querySelector('.call-picker__grid');
  const pickerCancel = document.querySelector('.call-picker__cancel');
  const pickerConfirm = document.querySelector('.call-picker__confirm');

  if (!triggerBtn || !card || !orbCanvas) return null;

  const orb = createAlchemicalOrb(orbCanvas, { compact: false });

  const state = {
    active: false,
    callId: null,
    startedAt: 0,
    mode: 'idle', // 'idle' | 'listening' | 'thinking' | 'tool' | 'speaking'
    preset: 'neutral',
    micMuted: false,
    speakerMuted: false,
    speed: 1.0,
    busyTurn: false,
    sharedSource: null, // { id, name, appIcon }
    pickerSelection: null,
  };

  let timerHandle = null;
  let frameTimer = null;
  let pillSyncTimer = null;

  // WebAudio playback + AnalyserNode for real voice amplitude on Alchemical Orb
  let playCtx = null;
  let playAnalyser = null;
  let currentAudio = null;
  let audioQueue = [];
  let isPlaying = false;

  // Mic capture + Segmenter for hands-free listening & barge-in
  let micStream = null;
  let micCtx = null;
  let micProc = null;
  let micSegmenter = null;
  let bargeInSpeechMs = 0;

  function ensurePlayAnalyser() {
    if (playCtx) return;
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    playCtx = new AC();
    playAnalyser = playCtx.createAnalyser();
    playAnalyser.fftSize = 256;
    playAnalyser.smoothingTimeConstant = 0.72;
    playAnalyser.connect(playCtx.destination);
  }

  function setVisualState(nextMode, nextPreset = state.preset) {
    state.mode = nextMode;
    if (nextPreset) state.preset = nextPreset;
    card.dataset.mode = nextMode;
    orb.setState(nextMode, state.preset);
    const g = GLYPH_CATALOG[presetToGlyph(state.preset, nextMode)] || GLYPH_CATALOG.neutral;
    if (glyphTagEl) {
      const stateText = nextMode === 'listening' ? 'Слушает'
        : nextMode === 'thinking' ? 'Думает'
          : nextMode === 'tool' ? 'Инструменты'
            : nextMode === 'speaking' ? `Говорит · ${g.ru}`
              : g.ru;
      glyphTagEl.textContent = stateText;
    }
    if (speakerEl) {
      speakerEl.textContent = nextMode === 'listening' ? 'Вы' : 'Альтаир';
    }
    syncPill();
  }

  function setCaption(text, placeholder = false) {
    if (!captionEl) return;
    captionEl.textContent = text;
    captionEl.classList.toggle('is-placeholder', placeholder);
    captionEl.scrollTop = captionEl.scrollHeight;
  }

  function syncPill(extraAmp = null) {
    if (!state.active) return;
    host.callPillSync?.({
      active: true,
      mode: state.mode,
      preset: state.preset,
      micMuted: state.micMuted,
      speakerMuted: state.speakerMuted,
      ...(extraAmp !== null && { amplitude: extraAmp }),
    });
  }

  function stopPlayback() {
    audioQueue = [];
    isPlaying = false;
    if (currentAudio) {
      try {
        currentAudio.pause();
        if (currentAudio._blobUrl) URL.revokeObjectURL(currentAudio._blobUrl);
      } catch {}
      currentAudio = null;
    }
    orb.attachAnalyser(null);
    orb.setAmplitude(0);
  }

  function applySpeed(nextSpeed) {
    state.speed = nextSpeed;
    const label = `${Number(nextSpeed.toFixed(2))}×`;
    if (btnSpeed) btnSpeed.textContent = label;
    if (speedValEl) speedValEl.textContent = label;
    speedPop?.querySelectorAll('.call-speed-stop').forEach((el) => {
      el.classList.toggle('is-selected', Number(el.dataset.speed) === nextSpeed);
    });
    if (currentAudio) {
      currentAudio.playbackRate = nextSpeed;
      currentAudio.preservesPitch = true;
    }
    if (state.active && state.callId) {
      host.callControls?.(state.callId, { speed: nextSpeed });
    }
  }

  function enqueueMp3(bytes, meta = {}) {
    if (!state.active || state.speakerMuted || !bytes?.byteLength) return;
    audioQueue.push({ bytes, meta });
    if (!isPlaying) void pumpAudioQueue();
  }

  async function pumpAudioQueue() {
    if (isPlaying || !audioQueue.length || state.speakerMuted || !state.active) return;
    isPlaying = true;
    while (audioQueue.length && state.active && !state.speakerMuted) {
      const item = audioQueue.shift();
      const blob = new Blob([item.bytes], { type: 'audio/mpeg' });
      const blobUrl = URL.createObjectURL(blob);
      const audio = new Audio(blobUrl);
      audio._blobUrl = blobUrl;
      audio.playbackRate = state.speed;
      audio.preservesPitch = true;
      currentAudio = audio;

      if (item.meta?.preset) setVisualState('speaking', item.meta.preset);
      else setVisualState('speaking', state.preset);

      try {
        ensurePlayAnalyser();
        if (playCtx && playAnalyser) {
          if (playCtx.state === 'suspended') await playCtx.resume().catch(() => {});
          const src = playCtx.createMediaElementSource(audio);
          src.connect(playAnalyser);
          orb.attachAnalyser(playAnalyser);
        }
      } catch {}

      await new Promise((resolve) => {
        audio.onended = resolve;
        audio.onerror = resolve;
        audio.onpause = resolve;
        audio.play().catch(resolve);
      });
      URL.revokeObjectURL(blobUrl);
      if (currentAudio === audio) currentAudio = null;
    }
    isPlaying = false;
    orb.attachAnalyser(null);
    orb.setAmplitude(0);
    if (state.active && !state.busyTurn) {
      setVisualState(state.micMuted ? 'idle' : 'listening', state.preset);
    }
  }

  async function startMic() {
    if (micStream || !navigator.mediaDevices?.getUserMedia) return;
    try {
      micStream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
      });
      const AC = window.AudioContext || window.webkitAudioContext;
      micCtx = new AC();
      const src = micCtx.createMediaStreamSource(micStream);
      micProc = micCtx.createScriptProcessor(4096, 1, 1);

      micSegmenter = new Segmenter(async (chunks) => {
        if (!state.active || state.micMuted) return;
        const total = chunks.reduce((acc, c) => acc + c.length, 0);
        const flat = new Float32Array(total);
        let off = 0;
        for (const c of chunks) { flat.set(c, off); off += c.length; }
        const wav = encodeWav(resample(flat, micCtx.sampleRate, RATE), RATE);
        setCaption('Распознаю речь…', true);
        try {
          const r = await host.transcribe(wav, { wake: false });
          const text = String(r?.text || '').trim();
          if (!text || !state.active) {
            if (state.active && !state.busyTurn) setCaption('Слушаю. Говори или напиши внизу…', true);
            return;
          }
          await sendTurn(text);
        } catch {
          if (state.active) setCaption('Не расслышала. Повтори или напиши текстом.', true);
        }
      }, { preMs: 800, silenceMs: 2200, minMs: 350, maxMs: 90000 });

      micProc.onaudioprocess = (ev) => {
        if (!state.active || state.micMuted) return;
        const ch = ev.inputBuffer.getChannelData(0);
        let s = 0;
        for (let i = 0; i < ch.length; i++) s += ch[i] * ch[i];
        const level = Math.sqrt(s / Math.max(1, ch.length));
        const ms = (ch.length / micCtx.sampleRate) * 1000;

        // Live orb amplitude feedback when listening to user
        if (state.mode === 'listening' && !isPlaying) {
          orb.setAmplitude(Math.min(1, level * 5.5));
        }

        // Barge-in: sustained user voice while Altair is speaking interrupts playback & active turn
        if (isPlaying || state.busyTurn) {
          if (level > 0.045) {
            bargeInSpeechMs += ms;
            if (bargeInSpeechMs >= BARGE_IN_MS) {
              bargeInSpeechMs = 0;
              void interruptNow();
            }
          } else {
            bargeInSpeechMs = 0;
          }
          return;
        }
        micSegmenter.push(new Float32Array(ch), ms);
      };

      src.connect(micProc);
      micProc.connect(micCtx.destination);
    } catch (err) {
      setCaption(`Микрофон недоступен (${err?.message || 'нет доступа'}). Можно писать текстом.`, true);
      state.micMuted = true;
      btnMic?.classList.add('is-muted');
    }
  }

  function stopMic() {
    try { micProc?.disconnect(); } catch {}
    try { micCtx?.close(); } catch {}
    try { micStream?.getTracks().forEach((t) => t.stop()); } catch {}
    micProc = null;
    micCtx = null;
    micStream = null;
    micSegmenter = null;
    bargeInSpeechMs = 0;
  }

  async function interruptNow() {
    stopPlayback();
    if (state.active && state.callId) {
      await host.callInterrupt?.(state.callId).catch(() => {});
    }
    state.busyTurn = false;
    setVisualState(state.micMuted ? 'idle' : 'listening', state.preset);
    setCaption('Слушаю…', true);
  }

  async function pushCurrentSharedFrame() {
    if (!state.active || !state.callId || !state.sharedSource) return;
    try {
      const cap = await host.callCaptureSource?.(state.sharedSource.id);
      if (cap?.ok && cap.dataBase64) {
        await host.callFrame?.(state.callId, {
          dataBase64: cap.dataBase64,
          mime: 'image/jpeg',
          source: state.sharedSource.kind || 'window',
          label: state.sharedSource.name,
        });
      }
    } catch {}
  }

  function startFrameLoop() {
    stopFrameLoop();
    if (!state.sharedSource || !state.active) return;
    void pushCurrentSharedFrame();
    frameTimer = setInterval(() => { void pushCurrentSharedFrame(); }, FRAME_INTERVAL_MS);
  }

  function stopFrameLoop() {
    if (frameTimer) { clearInterval(frameTimer); frameTimer = null; }
  }

  function attachSharedSource(src) {
    state.sharedSource = src || null;
    screenBtn?.classList.toggle('is-active', Boolean(src));
    if (shareChip) shareChip.hidden = !src;
    if (src) {
      if (shareChipName) shareChipName.textContent = src.name;
      if (shareChipIcon) {
        if (src.appIcon) { shareChipIcon.src = src.appIcon; shareChipIcon.hidden = false; }
        else { shareChipIcon.hidden = true; }
      }
      if (state.active) startFrameLoop();
    } else {
      stopFrameLoop();
      if (state.active && state.callId) {
        host.callControls?.(state.callId, { cameraOn: false });
      }
    }
  }

  async function openSourcePicker() {
    if (!pickerBackdrop || !pickerGrid) return;
    state.pickerSelection = null;
    pickerGrid.innerHTML = '<p class="call-picker__sub">Ищу открытые окна и экраны…</p>';
    pickerBackdrop.hidden = false;
    if (pickerConfirm) pickerConfirm.disabled = true;

    const res = await host.callSources?.();
    pickerGrid.innerHTML = '';
    const sources = res?.sources || [];
    if (!sources.length) {
      pickerGrid.innerHTML = '<p class="call-picker__sub">Не удалось получить список окон.</p>';
      return;
    }
    for (const s of sources) {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'call-picker__item';
      item.innerHTML = `
        <img class="call-picker__thumb" src="${s.thumbnail}" alt="">
        <div class="call-picker__label">
          ${s.appIcon ? `<img src="${s.appIcon}" alt="">` : ''}
          <span></span>
        </div>`;
      item.querySelector('.call-picker__label span').textContent = s.name;
      item.addEventListener('click', () => {
        pickerGrid.querySelectorAll('.call-picker__item').forEach((el) => el.classList.remove('is-selected'));
        item.classList.add('is-selected');
        state.pickerSelection = s;
        if (pickerConfirm) pickerConfirm.disabled = false;
      });
      item.addEventListener('dblclick', () => {
        attachSharedSource(s);
        pickerBackdrop.hidden = true;
      });
      pickerGrid.appendChild(item);
    }
  }

  let liveReplyAcc = '';

  async function sendTurn(text, extraImages = []) {
    if (!state.active || !state.callId) return false;
    const clean = String(text || '').trim();
    if (!clean && !extraImages.length && !state.sharedSource) return false;

    if (state.busyTurn || isPlaying) await interruptNow();
    if (state.sharedSource) await pushCurrentSharedFrame();

    const ctx = getChatContext?.() || {};
    state.busyTurn = true;
    liveReplyAcc = '';
    setVisualState('thinking', state.preset);
    setCaption(clean || 'Смотрю на экран…', false);

    try {
      const res = await host.callTurn?.({
        callId: state.callId,
        text: clean,
        model: ctx.model || 'auto',
        effort: ctx.effort,
        images: extraImages,
        speakerMuted: state.speakerMuted,
      });
      if (res?.ok && res.showInChat && !res.persisted && typeof appendToolTurn === 'function') {
        appendToolTurn({
          userText: clean,
          reply: res.reply,
          tools: res.tools || [],
          steps: res.steps || [],
          thinking: res.thinking || '',
          artifacts: res.artifacts || [],
          model: res.brain,
        });
      } else {
        onLiveActivityStep?.(null);
      }
      if (res?.reply && !liveReplyAcc) setCaption(res.reply, false);
      if (res?.ok === false && !res.interrupted) {
        setCaption(res.error || 'Не удалось получить ответ.', true);
      }
    } finally {
      state.busyTurn = false;
      if (state.active && !isPlaying) {
        setVisualState(state.micMuted ? 'idle' : 'listening', state.preset);
      }
    }
    return true;
  }

  async function startCall() {
    if (state.active) return;
    const ctx = getChatContext?.() || {};
    const started = await host.callStart?.({
      chatId: ctx.chatId || '',
      mode: ctx.mode || 'chat',
      privateMode: Boolean(ctx.privateMode),
      ephemeral: Boolean(ctx.ephemeral),
      model: ctx.model || 'auto',
      effort: ctx.effort,
      speed: state.speed,
      history: ctx.history || [],
    });
    if (!started?.ok) return;

    state.active = true;
    state.callId = started.callId;
    state.startedAt = started.startedAt || Date.now();
    state.micMuted = false;
    state.speakerMuted = false;
    btnMic?.classList.remove('is-muted');
    btnSpk?.classList.remove('is-muted');
    triggerBtn.classList.add('is-active');

    card.hidden = false;
    card.classList.remove('is-collapsed');
    orb.start();
    setVisualState('listening', 'neutral');
    setCaption('Слушаю. Говори или напиши внизу…', true);
    appendDivider?.(started.marker);

    timerHandle = setInterval(() => {
      if (timerEl) timerEl.textContent = fmtClock((Date.now() - state.startedAt) / 1000);
    }, 1000);
    if (timerEl) timerEl.textContent = '00:00';

    pillSyncTimer = setInterval(() => syncPill(), 500);
    if (state.sharedSource) startFrameLoop();
    await startMic();
    syncPill();
  }

  async function endCall() {
    if (!state.active) return;
    const id = state.callId;
    state.active = false;
    state.callId = null;
    state.busyTurn = false;

    stopFrameLoop();
    stopMic();
    stopPlayback();
    orb.stop();
    if (timerHandle) { clearInterval(timerHandle); timerHandle = null; }
    if (pillSyncTimer) { clearInterval(pillSyncTimer); pillSyncTimer = null; }

    card.hidden = true;
    if (speedPop) speedPop.hidden = true;
    triggerBtn.classList.remove('is-active');
    host.callPillSync?.({ active: false });

    const ended = id ? await host.callEnd?.(id).catch(() => null) : null;
    if (ended?.ok) {
      appendDivider?.(ended.marker);
      if (ended.turnsCount > 0) {
        appendTranscriptCard?.({
          callId: id,
          filename: ended.filename,
          turnsCount: ended.turnsCount,
          toolTurnsCount: ended.toolTurnsCount,
          durationSec: ended.durationSec,
          artifact: ended.artifact,
          obsidianPath: ended.obsidianPath,
          vaultFile: ended.vaultFile,
          savedChatId: ended.savedChatId || null,
          markdown: ended.markdown,
          onOpen: () => openMarkdownPreview?.(ended.filename, ended.markdown),
        });
      }
    }
  }

  function toggleMic() {
    state.micMuted = !state.micMuted;
    btnMic?.classList.toggle('is-muted', state.micMuted);
    if (state.active && state.callId) {
      host.callControls?.(state.callId, { micMuted: state.micMuted });
      if (!isPlaying && !state.busyTurn) {
        setVisualState(state.micMuted ? 'idle' : 'listening', state.preset);
      }
    }
    syncPill();
  }

  function toggleSpeaker() {
    state.speakerMuted = !state.speakerMuted;
    btnSpk?.classList.toggle('is-muted', state.speakerMuted);
    if (state.speakerMuted) stopPlayback();
    if (state.active && state.callId) {
      host.callControls?.(state.callId, { speakerMuted: state.speakerMuted });
    }
    syncPill();
  }

  // Subscribe to streamed call events from main process
  host.onCallEvent?.((ev) => {
    if (!state.active || !ev || ev.callId !== state.callId) return;
    if (ev.type === 'thinking') {
      if (state.mode !== 'tool') setVisualState('thinking', state.preset);
    } else if (ev.type === 'activity') {
      const toolLabel = ev.data?.label || ev.data?.detail?.tool || ev.data?.tool || ev.data?.name;
      if (toolLabel && (ev.data?.detail?.tool || ev.data?.tool || String(ev.data?.id || '').startsWith('tool-') || ['tool', 'connector', 'web', 'terminal', 'docker', 'file', 'media'].includes(ev.data?.kind))) {
        setVisualState('tool', state.preset);
        setCaption(`Инструмент: ${toolLabel}…`, true);
        onLiveActivityStep?.({
          id: ev.data.id || toolLabel,
          label: toolLabel,
          state: ev.data.state || 'running',
          target: ev.data.detail?.target || ev.data.detail?.input || '',
        });
      }
    } else if (ev.type === 'delta') {
      liveReplyAcc += String(ev.data?.delta || '');
      if (liveReplyAcc.trim()) setCaption(liveReplyAcc.trim(), false);
    } else if (ev.type === 'audio' && ev.bytes) {
      enqueueMp3(ev.bytes, ev.data);
    }
  });

  // Subscribe to floating taskbar mini-pill commands
  host.onCallPillCommand?.((action) => {
    if (action === 'toggle-mic') toggleMic();
    else if (action === 'toggle-speaker') toggleSpeaker();
    else if (action === 'end') void endCall();
  });

  // Wire buttons
  triggerBtn.addEventListener('click', () => {
    if (state.active) void endCall();
    else void startCall();
  });
  screenBtn?.addEventListener('click', () => void openSourcePicker());
  shareChipClose?.addEventListener('click', () => attachSharedSource(null));
  pickerCancel?.addEventListener('click', () => { pickerBackdrop.hidden = true; });
  pickerConfirm?.addEventListener('click', () => {
    if (state.pickerSelection) attachSharedSource(state.pickerSelection);
    pickerBackdrop.hidden = true;
  });
  pickerBackdrop?.addEventListener('click', (e) => {
    if (e.target === pickerBackdrop) pickerBackdrop.hidden = true;
  });

  btnMic?.addEventListener('click', toggleMic);
  btnSpk?.addEventListener('click', toggleSpeaker);
  btnCollapse?.addEventListener('click', () => card.classList.toggle('is-collapsed'));
  btnEnd?.addEventListener('click', () => void endCall());
  // Click on the Alchemical Orb while speaking to flush/send current dictated phrase immediately (or interrupt Altair)
  orbCanvas.style.cursor = 'pointer';
  orbCanvas.title = 'Нажми, чтобы сразу отправить фразу или перебить Альту';
  orbCanvas.addEventListener('click', () => {
    if (!state.active) return;
    if (isPlaying || state.busyTurn) {
      void interruptNow();
    } else if (micSegmenter) {
      micSegmenter.flush();
    }
  });

  btnSpeed?.addEventListener('click', (e) => {
    e.stopPropagation();
    if (speedPop) speedPop.hidden = !speedPop.hidden;
  });
  speedPop?.querySelectorAll('.call-speed-stop').forEach((btn) => {
    btn.addEventListener('click', () => {
      applySpeed(Number(btn.dataset.speed) || 1.0);
      speedPop.hidden = true;
    });
  });
  document.addEventListener('click', (e) => {
    if (speedPop && !speedPop.hidden && !e.target.closest('.call-speed-wrap')) {
      speedPop.hidden = true;
    }
  });

  applySpeed(1.0);

  window.addEventListener('beforeunload', () => {
    if (!state.active) return;
    stopFrameLoop();
    stopMic();
    stopPlayback();
    orb.stop();
    if (timerHandle) { clearInterval(timerHandle); timerHandle = null; }
    if (pillSyncTimer) { clearInterval(pillSyncTimer); pillSyncTimer = null; }
  });

  return {
    isActive: () => state.active,
    getCallId: () => state.callId,
    startCall,
    endCall,
    sendTurn,
    interruptNow,
    getSharedSource: () => state.sharedSource,
    SPEED_STOPS,
  };
}
