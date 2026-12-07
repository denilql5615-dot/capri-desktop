// Alchemical Liquid-Glass Spring Equalizer for ALTAI:RE Live Call (60 FPS Canvas, HiDPI).
// - Unified Altair signature gold-amber palette (#FFF59D -> #FFC107 -> #FF9800), with subtle
//   temperature/saturation/luminosity shifts per emotion (zero neon rainbow clutter).
// - Underdamped spring-physics contour morphing (morphicons style: dense contours + elastic settle).
// - Liquid-glass circular lens (reactdrops.dev inspired: dark obsidian disc, orbiting amber-gold
//   optical caustic rim + cool counter-dispersion glint + elastic ring decay ripple on morph/voice).
// - Choreography:
//     * thinking -> Philosopher's Stone (steady circle, inner triangle snappy spring 180 deg steps).
//     * tool entry -> Star of David (both circumcentered triangles snappy spring counter-rotate 180 deg).
//     * tool active -> swaps through alchemical glyphs every 1.5s via spring morphs, then locks on target emotion.
// - Crisp at both 68-72px (in-chat prompter) and 28px (floating taskbar mini-pill).

const SAMPLES = 48;
const SQRT3_2 = 0.8660254;

function samplePolyline(pts, closed = false, count = SAMPLES) {
  const segs = [];
  let total = 0;
  const n = closed ? pts.length : pts.length - 1;
  for (let i = 0; i < n; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    segs.push({ a, b, len });
    total += len;
  }
  if (total === 0) return Array.from({ length: count }, () => [0, 0]);
  const out = [];
  for (let k = 0; k < count; k++) {
    const target = (k / (closed ? count : Math.max(1, count - 1))) * total;
    let acc = 0;
    let placed = false;
    for (const s of segs) {
      if (acc + s.len >= target || s === segs[segs.length - 1]) {
        const t = s.len > 0 ? Math.max(0, Math.min(1, (target - acc) / s.len)) : 0;
        out.push([s.a[0] + (s.b[0] - s.a[0]) * t, s.a[1] + (s.b[1] - s.a[1]) * t]);
        placed = true;
        break;
      }
      acc += s.len;
    }
    if (!placed) out.push([pts[0][0], pts[0][1]]);
  }
  return out;
}

function sampleCircle(cx, cy, r, startAngle = -Math.PI / 2, count = SAMPLES) {
  const out = [];
  for (let i = 0; i < count; i++) {
    const a = startAngle + (i / count) * Math.PI * 2;
    out.push([cx + Math.cos(a) * r, cy + Math.sin(a) * r]);
  }
  return out;
}

function sampleLemniscate(cy, rx, ry, count = SAMPLES) {
  const out = [];
  for (let i = 0; i < count; i++) {
    const t = (i / count) * Math.PI * 2;
    const denom = 1 + Math.sin(t) * Math.sin(t);
    out.push([(rx * Math.cos(t)) / denom, cy + (ry * Math.sin(t) * Math.cos(t)) / denom]);
  }
  return out;
}

// Circumcentered equilateral triangles around (cx, cy) so 180 deg rotations stay dead-centered.
function sampleTriangleUp(cx, cy, r) {
  const pts = [
    [cx, cy - r],
    [cx + r * SQRT3_2, cy + r * 0.5],
    [cx - r * SQRT3_2, cy + r * 0.5],
  ];
  return samplePolyline(pts, true, SAMPLES);
}

function sampleTriangleDown(cx, cy, r) {
  const pts = [
    [cx, cy + r],
    [cx - r * SQRT3_2, cy - r * 0.5],
    [cx + r * SQRT3_2, cy - r * 0.5],
  ];
  return samplePolyline(pts, true, SAMPLES);
}

const EMPTY_RING = Array.from({ length: SAMPLES }, () => [0, 0]);
const EMPTY_SEG = [0, 0, 0, 0, 0];

// Signature Altair Gold-Amber palette (#FFF59D -> #FFC107 -> #FF9800) with subtle emotional tonal shifts.
export const GLYPH_CATALOG = {
  neutral: {
    id: 'neutral',
    ru: 'Воздух',
    primary: sampleTriangleUp(0, 0.08, 0.80),
    secondary: EMPTY_RING,
    secondaryAlpha: 0,
    lines: [
      [-0.56, -0.18, 0.56, -0.18, 1],
      EMPTY_SEG,
      EMPTY_SEG,
    ],
    colors: ['#FFF59D', '#FFC107', '#FF9800'],
    glow: 'rgba(255, 193, 7, 0.38)',
    spin: 0,
  },
  warm: {
    id: 'warm',
    ru: 'Вода',
    primary: sampleTriangleDown(0, -0.08, 0.80),
    secondary: EMPTY_RING,
    secondaryAlpha: 0,
    lines: [EMPTY_SEG, EMPTY_SEG, EMPTY_SEG],
    colors: ['#FFE8A3', '#FFCA3A', '#F59E0B'],
    glow: 'rgba(255, 202, 58, 0.36)',
    spin: 0,
  },
  fire: {
    id: 'fire',
    ru: 'Огонь',
    primary: sampleTriangleUp(0, 0.08, 0.84),
    secondary: EMPTY_RING,
    secondaryAlpha: 0,
    lines: [EMPTY_SEG, EMPTY_SEG, EMPTY_SEG],
    colors: ['#FFF9C4', '#FFD54F', '#FF8F00'],
    glow: 'rgba(255, 180, 30, 0.44)',
    spin: 0,
  },
  mercury: {
    id: 'mercury',
    ru: 'Ртуть',
    primary: sampleCircle(0, -0.04, 0.39),
    secondary: EMPTY_RING,
    secondaryAlpha: 0,
    lines: [
      [0, 0.35, 0, 0.84, 1],
      [-0.28, 0.60, 0.28, 0.60, 1],
      [-0.34, -0.64, 0.34, -0.64, 0.95],
    ],
    extraArc: { cx: 0, cy: -0.64, r: 0.29, a0: 0.15 * Math.PI, a1: 0.85 * Math.PI },
    colors: ['#FFFDE7', '#FFE082', '#FFB300'],
    glow: 'rgba(255, 224, 130, 0.40)',
    spin: 0,
  },
  stone: {
    id: 'stone',
    ru: 'Философский камень',
    primary: sampleTriangleUp(0, 0, 0.62),
    secondary: sampleCircle(0, 0, 0.82),
    secondaryAlpha: 1,
    lines: [EMPTY_SEG, EMPTY_SEG, EMPTY_SEG],
    colors: ['#FFF59D', '#FFB300', '#F57C00'],
    glow: 'rgba(255, 179, 0, 0.42)',
    spin: 0,
  },
  earth: {
    id: 'earth',
    ru: 'Земля',
    primary: sampleTriangleDown(0, -0.08, 0.80),
    secondary: EMPTY_RING,
    secondaryAlpha: 0,
    lines: [
      [-0.56, 0.18, 0.56, 0.18, 1],
      EMPTY_SEG,
      EMPTY_SEG,
    ],
    colors: ['#D8C89E', '#B39354', '#8A6A32'],
    glow: 'rgba(179, 147, 84, 0.26)',
    spin: 0,
  },
  sulfur: {
    id: 'sulfur',
    ru: 'Сера',
    primary: sampleTriangleUp(0, -0.24, 0.48),
    secondary: EMPTY_RING,
    secondaryAlpha: 0,
    lines: [
      [0, 0.08, 0, 0.84, 1],
      [-0.36, 0.48, 0.36, 0.48, 1],
      EMPTY_SEG,
    ],
    colors: ['#FFD180', '#FF8F00', '#E65100'],
    glow: 'rgba(255, 111, 0, 0.44)',
    spin: 0,
  },
  salt: {
    id: 'salt',
    ru: 'Соль',
    primary: sampleCircle(0, 0, 0.68),
    secondary: EMPTY_RING,
    secondaryAlpha: 0,
    lines: [
      [-0.68, 0, 0.68, 0, 1],
      EMPTY_SEG,
      EMPTY_SEG,
    ],
    colors: ['#ECE0C0', '#C9AE74', '#9E7E43'],
    glow: 'rgba(201, 174, 116, 0.30)',
    spin: 0,
  },
  desire: {
    id: 'desire',
    ru: 'Чёрная Сера',
    primary: sampleLemniscate(0.40, 0.72, 0.48),
    secondary: EMPTY_RING,
    secondaryAlpha: 0,
    lines: [
      [0, -0.82, 0, 0.18, 1],
      [-0.34, -0.54, 0.34, -0.54, 1],
      [-0.34, -0.22, 0.34, -0.22, 1],
    ],
    colors: ['#FFCC80', '#D85A17', '#8E240E'],
    glow: 'rgba(216, 90, 23, 0.42)',
    spin: 0,
  },
  tool: {
    id: 'tool',
    ru: 'Звезда Давида',
    primary: sampleTriangleUp(0, 0, 0.78),
    secondary: sampleTriangleDown(0, 0, 0.78),
    secondaryAlpha: 1,
    lines: [EMPTY_SEG, EMPTY_SEG, EMPTY_SEG],
    colors: ['#FFF59D', '#FFC107', '#FF6F00'],
    glow: 'rgba(255, 193, 7, 0.44)',
    spin: 0,
  },
};

export const TOOL_CYCLE_GLYPHS = ['neutral', 'warm', 'fire', 'mercury', 'stone', 'earth', 'salt', 'tool'];

const PRESET_TO_GLYPH = {
  neutral: 'neutral',
  warm: 'warm', empathy: 'warm', hope: 'warm',
  joy: 'fire', excitement: 'fire', pride: 'fire', admiration: 'fire',
  smirk: 'mercury', interest: 'mercury', surprise: 'mercury',
  awe: 'stone',
  sad: 'earth', longing: 'earth', disappointment: 'earth', boredom: 'earth', tears_overwhelmed: 'earth',
  annoyed_sam: 'sulfur', annoyed_yenn: 'sulfur', angry: 'sulfur', disgust: 'sulfur', jealousy: 'sulfur',
  anxiety: 'salt', fear: 'salt', guilt: 'salt', guilt_intense: 'salt',
  embarrassment_light: 'salt', embarrassment_shy: 'salt', embarrassment_flustered: 'salt',
  desire: 'desire',
};

export function presetToGlyph(preset, state = 'idle') {
  if (state === 'tool') return 'tool';
  if (state === 'thinking') return 'stone';
  return PRESET_TO_GLYPH[String(preset || '').toLowerCase()] || 'neutral';
}

function hexToRgb(hex) {
  const h = hex.replace('#', '');
  return [
    parseInt(h.slice(0, 2), 16),
    parseInt(h.slice(2, 4), 16),
    parseInt(h.slice(4, 6), 16),
  ];
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function rgba(rgb, a = 1) {
  return `rgba(${Math.round(rgb[0])}, ${Math.round(rgb[1])}, ${Math.round(rgb[2])}, ${Math.max(0, Math.min(1, a))})`;
}

function stepSpring(pos, vel, target, stiffness, damping, dt) {
  const force = (target - pos) * stiffness;
  const nextVel = (vel + force * dt) * Math.exp(-damping * dt);
  const nextPos = pos + nextVel * dt;
  return [nextPos, nextVel];
}

/**
 * Mount a 60 FPS Alchemical Liquid-Glass Spring Equalizer onto an HTMLCanvasElement.
 * Works cleanly at both 68-72px (in-chat prompter) and 28px (floating taskbar pill).
 */
export function createAlchemicalOrb(canvas, { compact = false } = {}) {
  const ctx = canvas.getContext('2d');
  let rafId = 0;
  let running = false;

  let mode = 'idle'; // 'idle' | 'listening' | 'thinking' | 'tool' | 'speaking'
  let targetPreset = 'neutral';
  let targetGlyph = GLYPH_CATALOG.neutral;

  // Underdamped spring morph state (morphicons-style crisp elastic morph)
  let fromPrimary = targetGlyph.primary.map((p) => [...p]);
  let fromSecondary = targetGlyph.secondary.map((p) => [...p]);
  let fromSecondaryAlpha = targetGlyph.secondaryAlpha;
  let fromLines = targetGlyph.lines.map((l) => [...l]);
  let fromArcAlpha = 0;

  let curPrimary = targetGlyph.primary.map((p) => [...p]);
  let curSecondary = targetGlyph.secondary.map((p) => [...p]);
  let curSecondaryAlpha = targetGlyph.secondaryAlpha;
  let curLines = targetGlyph.lines.map((l) => [...l]);
  let curArcAlpha = 0;
  let curColors = targetGlyph.colors.map(hexToRgb);

  let morphPos = 1;
  let morphVel = 0;

  // Spring-driven 180-deg step rotations (Philosopher's Stone & Star of David)
  let primaryRot = 0;
  let primaryRotVel = 0;
  let primaryRotTarget = 0;
  let secondaryRot = 0;
  let secondaryRotVel = 0;
  let secondaryRotTarget = 0;

  // Choreography timers
  let thinkStepTimer = 0;
  let toolEntryDone = false;
  let toolSwapTimer = 0;
  let toolCycleIdx = 0;

  // Liquid glass lens optical ripple
  let lensRipple = 0;
  let curScale = 1.0;
  let curAmp = 0;
  let targetAmp = 0;
  let phase = 0;
  let lastTs = 0;
  let analyser = null;
  let freqBuf = null;

  function beginMorphTo(glyph, { kickRipple = true } = {}) {
    if (!glyph || glyph.id === targetGlyph.id) return;
    fromPrimary = curPrimary.map((p) => [...p]);
    fromSecondary = curSecondary.map((p) => [...p]);
    fromSecondaryAlpha = curSecondaryAlpha;
    fromLines = curLines.map((l) => [...l]);
    fromArcAlpha = curArcAlpha;
    targetGlyph = glyph;
    morphPos = 0;
    morphVel = 0;
    if (kickRipple) lensRipple = 1.0;
  }

  function resetRotationsSmooth() {
    // Snap targets to nearest full 2*PI so triangles unwind minimally
    const twoPi = Math.PI * 2;
    primaryRotTarget = Math.round(primaryRot / twoPi) * twoPi;
    secondaryRotTarget = Math.round(secondaryRot / twoPi) * twoPi;
  }

  function resolveColors() {
    if (mode === 'listening') {
      // Soft attentive warm gold (same Altair family, calmer luminosity)
      return ['#FFF8D6', '#FFD54F', '#FFB300'].map(hexToRgb);
    }
    return targetGlyph.colors.map(hexToRgb);
  }

  function sampleAudioLevel() {
    if (!analyser || !freqBuf) return targetAmp;
    analyser.getByteTimeDomainData(freqBuf);
    let sum = 0;
    for (let i = 0; i < freqBuf.length; i++) {
      const v = (freqBuf[i] - 128) / 128;
      sum += v * v;
    }
    const rms = Math.sqrt(sum / freqBuf.length);
    return Math.min(1, rms * 3.4);
  }

  function resizeIfNeeded() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const rect = canvas.getBoundingClientRect();
    const w = Math.max(24, Math.round(rect.width || (compact ? 28 : 68)));
    const h = Math.max(24, Math.round(rect.height || (compact ? 28 : 68)));
    const pw = Math.round(w * dpr);
    const ph = Math.round(h * dpr);
    if (canvas.width !== pw || canvas.height !== ph) {
      canvas.width = pw;
      canvas.height = ph;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { w, h };
  }

  function strokePoints(pts, cx, cy, rad, waveAmt, phaseOff, closed = true) {
    ctx.beginPath();
    for (let i = 0; i < pts.length; i++) {
      let [x, y] = pts[i];
      if (waveAmt > 0.002) {
        const len = Math.hypot(x, y) || 1;
        const w = Math.sin(i * 0.55 + phase * 4.5 + phaseOff) * waveAmt;
        x += (x / len) * w;
        y += (y / len) * w;
      }
      const px = cx + x * rad;
      const py = cy + y * rad;
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    if (closed) ctx.closePath();
    ctx.stroke();
  }

  function drawLiquidGlassLens(cx, cy, lensR) {
    if (compact) {
      // Compact 28px taskbar pill: minimal crisp 1px glass rim so glyph stays razor-sharp
      ctx.save();
      ctx.beginPath();
      ctx.arc(cx, cy, lensR, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(18, 16, 13, 0.85)';
      ctx.fill();
      ctx.lineWidth = 1;
      ctx.strokeStyle = rgba(curColors[1], 0.34 + curAmp * 0.25);
      ctx.stroke();
      ctx.restore();
      return;
    }

    ctx.save();
    // 1. Dark obsidian circular lens interior with warm glass depth
    const bgGrad = ctx.createRadialGradient(
      cx - lensR * 0.25, cy - lensR * 0.28, lensR * 0.08,
      cx, cy, lensR,
    );
    bgGrad.addColorStop(0, 'rgba(34, 30, 24, 0.92)');
    bgGrad.addColorStop(0.68, 'rgba(16, 15, 13, 0.96)');
    bgGrad.addColorStop(1, 'rgba(38, 28, 16, 0.94)');
    ctx.beginPath();
    ctx.arc(cx, cy, lensR, 0, Math.PI * 2);
    ctx.fillStyle = bgGrad;
    ctx.fill();

    // 2. Clip inside circular lens for optical edge dispersion (reactdrops.dev liquid glass feel)
    ctx.save();
    ctx.beginPath();
    ctx.arc(cx, cy, lensR, 0, Math.PI * 2);
    ctx.clip();

    const orbit = phase * 1.1;
    const edgeBoost = 0.42 + curAmp * 0.38 + lensRipple * 0.45;

    // Warm golden-amber caustic arc sliding along inner lens rim
    ctx.save();
    ctx.lineWidth = 3.2 + curAmp * 1.4;
    ctx.lineCap = 'round';
    ctx.shadowColor = rgba(curColors[2], 0.85);
    ctx.shadowBlur = 8;
    const warmGrad = ctx.createLinearGradient(
      cx + Math.cos(orbit) * lensR, cy + Math.sin(orbit) * lensR,
      cx - Math.cos(orbit) * lensR, cy - Math.sin(orbit) * lensR,
    );
    warmGrad.addColorStop(0, rgba(curColors[0], Math.min(0.95, edgeBoost)));
    warmGrad.addColorStop(0.45, rgba(curColors[1], Math.min(0.8, edgeBoost * 0.85)));
    warmGrad.addColorStop(1, rgba(curColors[2], 0.04));
    ctx.strokeStyle = warmGrad;
    ctx.beginPath();
    ctx.arc(cx, cy, lensR - 1.6, orbit - 1.05, orbit + 1.05);
    ctx.stroke();
    ctx.restore();

    // Cool subtle optical counter-dispersion glint opposite the warm caustic (authentic glass refraction)
    ctx.save();
    ctx.lineWidth = 2.0;
    ctx.lineCap = 'round';
    ctx.strokeStyle = `rgba(218, 232, 255, ${0.18 + lensRipple * 0.20 + curAmp * 0.12})`;
    ctx.shadowColor = 'rgba(200, 222, 255, 0.45)';
    ctx.shadowBlur = 5;
    ctx.beginPath();
    ctx.arc(cx, cy, lensR - 1.8, orbit + Math.PI - 0.65, orbit + Math.PI + 0.65);
    ctx.stroke();
    ctx.restore();

    // Soft curved top-left glass specular dome highlight
    const specGrad = ctx.createLinearGradient(cx - lensR * 0.7, cy - lensR * 0.9, cx + lensR * 0.3, cy + lensR * 0.2);
    specGrad.addColorStop(0, 'rgba(255, 252, 235, 0.18)');
    specGrad.addColorStop(0.45, 'rgba(255, 245, 190, 0.04)');
    specGrad.addColorStop(1, 'rgba(255, 245, 190, 0)');
    ctx.beginPath();
    ctx.ellipse(cx - lensR * 0.14, cy - lensR * 0.36, lensR * 0.66, lensR * 0.36, -0.35, 0, Math.PI * 2);
    ctx.fillStyle = specGrad;
    ctx.fill();

    // Elastic optical ring decay wave inside the lens on morph/snap
    if (lensRipple > 0.02) {
      const rWave = lensR * (0.38 + (1 - lensRipple) * 0.62);
      ctx.beginPath();
      ctx.arc(cx, cy, rWave, 0, Math.PI * 2);
      ctx.lineWidth = 1.6;
      ctx.strokeStyle = rgba(curColors[0], lensRipple * 0.42);
      ctx.stroke();
    }
    ctx.restore();

    // 3. Outer crisp glass bevel hairline
    ctx.beginPath();
    ctx.arc(cx, cy, lensR, 0, Math.PI * 2);
    ctx.lineWidth = 1.1;
    ctx.strokeStyle = rgba(curColors[0], 0.24 + curAmp * 0.18 + lensRipple * 0.24);
    ctx.stroke();
    ctx.restore();
  }

  function drawFrame(ts) {
    if (!running) return;
    const dt = lastTs ? Math.min(0.05, (ts - lastTs) / 1000) : 0.016;
    lastTs = ts;

    const colorT = 1 - Math.exp(-dt * 9);
    const ampT = 1 - Math.exp(-dt * 18);

    const liveAmp = sampleAudioLevel();
    curAmp = lerp(curAmp, liveAmp, ampT);
    lensRipple = Math.max(0, lensRipple - dt * 2.2);

    // Choreography timers
    if (mode === 'thinking') {
      thinkStepTimer += dt;
      if (thinkStepTimer >= 1.05) {
        thinkStepTimer = 0;
        primaryRotTarget += Math.PI; // snappy 180 deg flick
        lensRipple = Math.max(lensRipple, 0.72);
      }
    } else if (mode === 'tool') {
      toolSwapTimer += dt;
      if (!toolEntryDone) {
        if (toolSwapTimer >= 0.95) {
          toolEntryDone = true;
          toolSwapTimer = 0;
          resetRotationsSmooth();
          toolCycleIdx = (toolCycleIdx + 1) % TOOL_CYCLE_GLYPHS.length;
          beginMorphTo(GLYPH_CATALOG[TOOL_CYCLE_GLYPHS[toolCycleIdx]]);
        }
      } else if (toolSwapTimer >= 1.5) {
        toolSwapTimer = 0;
        toolCycleIdx = (toolCycleIdx + 1) % TOOL_CYCLE_GLYPHS.length;
        const nextId = TOOL_CYCLE_GLYPHS[toolCycleIdx];
        beginMorphTo(GLYPH_CATALOG[nextId]);
        if (nextId === 'tool') {
          primaryRotTarget += Math.PI;
          secondaryRotTarget -= Math.PI;
        } else {
          resetRotationsSmooth();
        }
      }
    }

    // Spring-integrate morph progress (snappy elastic settle like morphicons)
    if (Math.abs(1 - morphPos) > 0.0008 || Math.abs(morphVel) > 0.0008) {
      [morphPos, morphVel] = stepSpring(morphPos, morphVel, 1, 240, 18.5, dt);
    } else {
      morphPos = 1;
      morphVel = 0;
    }

    // Spring-integrate 180-deg snappy rotations (Philosopher's Stone & Star of David)
    [primaryRot, primaryRotVel] = stepSpring(primaryRot, primaryRotVel, primaryRotTarget, 210, 16.5, dt);
    [secondaryRot, secondaryRotVel] = stepSpring(secondaryRot, secondaryRotVel, secondaryRotTarget, 210, 16.5, dt);

    // Subtle figure scale: contracts while listening, expands on voice
    const breath = Math.sin(phase * 1.9) * 0.015;
    const desiredScale = mode === 'listening'
      ? 0.90 + curAmp * 0.05 + breath * 0.5
      : mode === 'speaking'
        ? 1.05 + curAmp * 0.11 + breath * 0.4
        : mode === 'thinking' || mode === 'tool'
          ? 0.99 + lensRipple * 0.045
          : 0.96 + breath;
    curScale = lerp(curScale, desiredScale, 1 - Math.exp(-dt * 11));

    phase += dt * (mode === 'speaking' ? (1.8 + curAmp * 2.4) : mode === 'tool' ? 1.65 : 1.05);

    // Compute spring-morphed vertices & lines
    const tp = targetGlyph.primary;
    const tsPts = targetGlyph.secondary;
    const m = morphPos;
    for (let i = 0; i < SAMPLES; i++) {
      curPrimary[i][0] = lerp(fromPrimary[i][0], tp[i][0], m);
      curPrimary[i][1] = lerp(fromPrimary[i][1], tp[i][1], m);
      curSecondary[i][0] = lerp(fromSecondary[i][0], tsPts[i][0], m);
      curSecondary[i][1] = lerp(fromSecondary[i][1], tsPts[i][1], m);
    }
    curSecondaryAlpha = Math.max(0, Math.min(1, lerp(fromSecondaryAlpha, targetGlyph.secondaryAlpha, m)));

    for (let i = 0; i < 3; i++) {
      for (let j = 0; j < 5; j++) {
        curLines[i][j] = lerp(fromLines[i][j], targetGlyph.lines[i][j], m);
      }
      curLines[i][4] = Math.max(0, Math.min(1, curLines[i][4]));
    }
    curArcAlpha = Math.max(0, Math.min(1, lerp(fromArcAlpha, targetGlyph.extraArc ? 1 : 0, m)));

    const desiredCols = resolveColors();
    for (let i = 0; i < 3; i++) {
      for (let c = 0; c < 3; c++) {
        curColors[i][c] = lerp(curColors[i][c], desiredCols[i][c], colorT);
      }
    }

    const { w, h } = resizeIfNeeded();
    ctx.clearRect(0, 0, w, h);

    const cx = w / 2;
    const cy = h / 2;
    const lensR = Math.min(w, h) * 0.475;
    // Draw circular liquid-glass lens behind the alchemical contour
    drawLiquidGlassLens(cx, cy, lensR);

    const baseRad = Math.min(w, h) * (compact ? 0.36 : 0.325) * curScale;

    // Flowing golden-amber gradient orbiting ALONG the dense contour
    const gx = Math.cos(phase * 1.35) * baseRad * 1.25;
    const gy = Math.sin(phase * 1.35) * baseRad * 1.25;
    const grad = ctx.createLinearGradient(cx - gx, cy - gy, cx + gx, cy + gy);
    grad.addColorStop(0, rgba(curColors[0], 1));
    grad.addColorStop(0.5, rgba(curColors[1], 1));
    grad.addColorStop(1, rgba(curColors[2], 1));

    const baseStroke = compact ? 2.0 : 3.0;
    const strokeW = baseStroke * (1 + curAmp * 0.48);
    const waveAmt = (mode === 'speaking' || mode === 'listening') ? curAmp * (compact ? 0.04 : 0.058) : 0;

    const renderGlyphPass = (width, alpha, blur) => {
      ctx.save();
      ctx.globalAlpha = alpha;
      ctx.strokeStyle = grad;
      ctx.lineWidth = width;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      if (blur > 0) {
        ctx.shadowColor = rgba(curColors[1], 0.9);
        ctx.shadowBlur = blur;
      }

      // Primary contour (rotates in snappy 180 deg steps for Stone & Star of David)
      ctx.save();
      ctx.translate(cx, cy);
      if (Math.abs(primaryRot) > 0.001) ctx.rotate(primaryRot);
      strokePoints(curPrimary, 0, 0, baseRad, waveAmt, 0, true);
      ctx.restore();

      // Secondary contour (steady outer circle for Stone; counter-rotates 180 deg for Star of David)
      if (curSecondaryAlpha > 0.02) {
        ctx.save();
        ctx.globalAlpha = alpha * curSecondaryAlpha;
        ctx.translate(cx, cy);
        if (Math.abs(secondaryRot) > 0.001) ctx.rotate(secondaryRot);
        strokePoints(curSecondary, 0, 0, baseRad, waveAmt * 0.7, 1.8, true);
        ctx.restore();
      }

      // Accent lines
      for (let i = 0; i < 3; i++) {
        const [x1, y1, x2, y2, a] = curLines[i];
        if (a < 0.03) continue;
        if (i === 2 && curArcAlpha > 0.5) continue;
        ctx.save();
        ctx.globalAlpha = alpha * a;
        ctx.beginPath();
        ctx.moveTo(cx + x1 * baseRad, cy + y1 * baseRad);
        ctx.lineTo(cx + x2 * baseRad, cy + y2 * baseRad);
        ctx.stroke();
        ctx.restore();
      }

      // Mercury crescent horns
      if (curArcAlpha > 0.03) {
        const arc = GLYPH_CATALOG.mercury.extraArc;
        ctx.save();
        ctx.globalAlpha = alpha * curArcAlpha;
        ctx.beginPath();
        ctx.arc(cx + arc.cx * baseRad, cy + arc.cy * baseRad, arc.r * baseRad, arc.a0, arc.a1);
        ctx.stroke();
        ctx.restore();
      }

      ctx.restore();
    };

    // Pass 1: warm amber contour bloom
    renderGlyphPass(strokeW * (compact ? 1.8 : 2.1), 0.25 + curAmp * 0.18, compact ? 4 : 9);
    // Pass 2: crisp dense gradient contour
    renderGlyphPass(strokeW, 0.98, compact ? 1.5 : 3.5);

    rafId = requestAnimationFrame(drawFrame);
  }

  return {
    start() {
      if (running) return;
      running = true;
      lastTs = 0;
      rafId = requestAnimationFrame(drawFrame);
    },
    stop() {
      running = false;
      if (rafId) cancelAnimationFrame(rafId);
      rafId = 0;
    },
    setState(nextMode, preset = targetPreset) {
      const prevMode = mode;
      if (nextMode) mode = nextMode;
      if (preset !== undefined && preset !== null) targetPreset = preset;

      if (mode === 'tool') {
        if (prevMode !== 'tool') {
          // Entry: Star of David with immediate snappy 180 deg counter-rotation!
          toolEntryDone = false;
          toolSwapTimer = 0;
          toolCycleIdx = TOOL_CYCLE_GLYPHS.indexOf('tool');
          beginMorphTo(GLYPH_CATALOG.tool, { kickRipple: true });
          primaryRotTarget += Math.PI;
          secondaryRotTarget -= Math.PI;
          lensRipple = 1.0;
        }
        return;
      }

      if (mode === 'thinking') {
        if (prevMode !== 'thinking') {
          thinkStepTimer = 0.25; // first snappy 180 deg flick comes promptly
          resetRotationsSmooth();
          beginMorphTo(GLYPH_CATALOG.stone, { kickRipple: true });
        }
        return;
      }

      // speaking / listening / idle: cancel tool swap & lock cleanly onto target emotion glyph
      resetRotationsSmooth();
      const glyphId = presetToGlyph(targetPreset, mode);
      beginMorphTo(GLYPH_CATALOG[glyphId] || GLYPH_CATALOG.neutral, { kickRipple: prevMode !== mode });
    },
    setAmplitude(level) {
      targetAmp = Math.max(0, Math.min(1, Number(level) || 0));
    },
    attachAnalyser(node) {
      analyser = node || null;
      freqBuf = analyser ? new Uint8Array(analyser.fftSize) : null;
    },
    getState() {
      return { mode, preset: targetPreset, glyph: targetGlyph.id };
    },
  };
}
