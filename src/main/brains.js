'use strict';

const { isAuxiliaryModel } = require('./phone-model');

// Tiny RAG embedding models and Vulkan1 vision sidecar tags can sit in Ollama /api/ps without
// blocking local chat brain selection (especially Inkling Turbo on :8769).
const isEmbeddingModel = (model) => /(?:^|\/)(?:nomic-embed|mxbai-embed|bge-|all-minilm|snowflake-arctic-embed|embeddinggemma)/i.test(String(model || ''));
const isNonBlockingOllamaModel = (model) => isEmbeddingModel(model) || /(?:^|\/)lfm3-vl/i.test(String(model || ''));

// Her two local brains (chosen by the 2026-12-05/06 full 3-wave 249-task benchmark):
// - fast (Inkling 2 Mini GSQ-RCO Uncensored Turbo, 9.3 GB, 64K q4_0, ~33 tok/s): primary autonomous brain,
//   orchestrator, router, persona voice, tools, and 18+. Leaves 10-14 GB RAM free alongside Radeon 780M Voice/Eyes.
// - main (Qwen 4 35B-A3B, 36 GB, 16K mmap, effort=low): heavy local worker loaded only on demand ("основная модель",
//   "локально") or when the router/cloud escalates. Fast Turbo sidecar sleeps before Qwen 4 loads (8 GB VRAM).
// Roleplay is not a model: it's a prompt added to her chat (RP_PROMPT), never to workers, the router,
// notes, tasks on the PC or anything that sounds like an emergency.

const FAST = 'capri-inkling-gsq-uncensored:noproj';
const FAST_FALLBACK = 'capri-inkling-gsq-uncensored:turbo';
const MAIN = 'capri-qwen4-35b-a3b:noproj';
const MAIN_FALLBACK = 'qwen4:35b-a3b';
// the bench winner (2026-12-10): Qwen 4 Heretic v2 128K on PolyStrata is the heavy worker whenever its weights are
// there; the Ollama Q4_K_M 16K one stays the fallback
const MAIN_POLY = 'capri-qwen4-iq2:poly';
const polyHereticActive = () => {
  try { return require('./polystrata').profileFor(MAIN_POLY).ctx === 131072; } catch { return false; }
};
const VISION = 'capri-inkling-gsq-uncensored:noproj';
const VISION_BUSY = 'Локальная модель занята. Повтори запрос после её ответа.';
const ANALYSIS_PREDICT = 2048;
const ANALYSIS_CHARS = 4000;
// stored by older builds as her one chat model: read as "auto" (the roles) from now on
const LEGACY = [
  'gemma4:26b-a4b-it-qat', 'qwen3:8b', 'qwen3.5:4b', 'hf.co/limloop/MN-12B-Faun-RP-RU-GGUF:Q3_K_M',
  'capri-e4b-stage9-v2:latest', 'capri-e4b-stage9-v2:noproj', 'capri-e4b-stage9-v2-av:latest',
  'hf.co/llmfan46/gemma-4-E4B-it-uncensored-heretic-GGUF:Q4_K_M',
  'capri-gemma26b-heretic:noproj',
  'hf.co/llmfan46/gemma-4-26B-A4B-it-qat-q4_0-uncensored-heretic-GGUF:Q4_0',
  'capri-inkling-heretic:noproj', 'capri-inkling-heretic:eff02', 'capri-inkling-heretic:16k',
  'capri-inkling-gsq-base:noproj',
];

const L = '(?<![а-яёa-z])';
// "основной моделью", "подумай как следует", "включи большую": the main one, for this and the next 5 minutes
const MAIN_RE = new RegExp(`${L}(основн[а-яёa-z]* модел|больш[а-яёa-z]* модел|основн[а-яёa-z]* мозг|подумай (как следует|хорошенько|получше|глубже|серь[её]зно)|включи (основную|большую))`, 'i');
// "сделай локально", "без облака": not for the cloud workers, the main one does it here
const LOCAL_RE = new RegExp(`${L}(локально|локальн[а-яёa-z]* модел[а-яёa-z]*|без облака|без интернета|офлайн|оффлайн|offline)`, 'i');
// "быстрая модель", "отпусти основную": the main one out now, the fast one back
const FAST_RE = new RegExp(`${L}(быстр[а-яёa-z]* модел|л[её]гк[а-яёa-z]* модел|отпусти основную|выгрузи основную)`, 'i');
// "режим аналитика", "разбери документ", "длинная задача", "подробный разбор", "подробный отчёт"
const ANALYSIS_RE = new RegExp(
  `${L}(режим[а-яё]*\\s+аналитик[а-яё]*|разбер[а-яё]*\\s+(?:этот\\s+|эту\\s+|данный\\s+)?документ[а-яё]*|длинн[а-яё]*\\s+задач[а-яё]*|подробн[а-яё]*\\s+(?:разбор|отч[её]т)[а-яё]*)`,
  'i',
);
// anything like an emergency: the roleplay prompt stays out, whatever the mode
const EMERGENCY_RE = new RegExp(`${L}(кровотеч|кровь (хлещет|не останавлив)|не дыш|задыха|без сознания|потерял[а-яёa-z]* сознан|ожог|перелом|инсульт|инфаркт|сердечн[а-яёa-z]* приступ|отравил|отравлен|судорог|утону|захлебну|анафилак|скор(ую|ая)|112|03\\b|суицид|покончить с собой)`, 'i');
// "включи ролевой режим" / "выключи ролевой", "ролевой режим вкл/выкл"
const RP_ON_RE = new RegExp(`${L}(включи|вруби|запусти|давай)\\s+(ролев[а-яёa-z]*|rp)(\\s+режим)?`, 'i');
const RP_OFF_RE = new RegExp(`${L}(выключи|отключи|выруби|хватит|стоп|закончи)\\s+(ролев[а-яёa-z]*|rp)(\\s+режим)?`, 'i');

const RP_PROMPT = [
  'Режим ролевой игры. Пишешь прозу для взрослого читателя, который сам выбрал этот жанр.',
  'Все персонажи совершеннолетние (18+), всё происходит по их взаимному согласию.',
  'Не затемняй кадр, не уходи в эвфемизмы и не обрывай сцену: описывай прямо и подробно, в стиле, который задаёт пользователь.',
  'Держи характер, сеттинг и тон сцены. Выходи из роли, только если пользователь просит или речь о реальной беде.',
].join(' ');

const wantsMain = (text) => MAIN_RE.test(String(text || ''));
const wantsLocal = (text) => LOCAL_RE.test(String(text || ''));
const wantsFast = (text) => FAST_RE.test(String(text || ''));
const wantsAnalysis = (text) => ANALYSIS_RE.test(String(text || ''));
const isEmergency = (text) => EMERGENCY_RE.test(String(text || ''));

/** Long-task ("аналитик") activation predicate for ordinary local Ollama auto-role turns. */
function analysisMode(cfg, { rolesReady = false, auto = false, tor = false, text = '' } = {}) {
  const said = typeof text === 'string' ? text : '';
  if (cfg?.provider !== 'ollama' || !rolesReady || !auto || cfg?.rp === true || tor || !said || wantsFast(said)) {
    return { active: false, numPredict: undefined };
  }
  const active = wantsAnalysis(said) || said.length > ANALYSIS_CHARS;
  return active ? { active: true, numPredict: ANALYSIS_PREDICT } : { active: false, numPredict: undefined };
}

/** true / false when you turn roleplay on / off, null when the words aren't about it. */
function rpCommand(text) {
  const t = String(text || '').slice(0, 120);
  if (RP_OFF_RE.test(t)) return false;
  if (RP_ON_RE.test(t)) return true;
  return null;
}

/** Her chat messages with the roleplay prompt in the system one (a system one added if none). */
function withRp(messages) {
  const list = Array.isArray(messages) ? [...messages] : [];
  const at = list.findIndex((m) => m.role === 'system');
  if (at < 0) return [{ role: 'system', content: RP_PROMPT }, ...list];
  list[at] = { ...list[at], content: `${list[at].content}\n\n${RP_PROMPT}` };
  return list;
}

class Brains {
  /**
   * ollama: { unload(model), warm(model, keepAlive) }; fast / main: the model names (configurable).
   * onBeforeHeavy: optional async hook called before loading a heavy brain (e.g. put LFM3 Eyes on Vulkan1 to sleep).
   */
  constructor({ ollama, fast = FAST, main = MAIN, onBeforeHeavy = null } = {}) {
    Object.assign(this, { ollama, fast, main, onBeforeHeavy });
    this.selected = fast;
    this.mainRuns = 0;
    this.visionRunning = false;
    this.transition = null;
  }

  /** Prefer :noproj tags when installed, falling back gracefully to legacy projector tags if absent. */
  syncInstalled(installed = []) {
    if (!Array.isArray(installed) || !installed.length) return;
    const prevFast = this.fast;
    const prevMain = this.main;
    const nextFast = installed.includes(FAST) ? FAST : (installed.includes(FAST_FALLBACK) ? FAST_FALLBACK : this.fast);
    const nextMain = (installed.includes(MAIN_POLY) && polyHereticActive()) ? MAIN_POLY
      : installed.includes(MAIN) ? MAIN : (installed.includes(MAIN_FALLBACK) ? MAIN_FALLBACK : this.main);
    if (this.selected === prevFast) this.selected = nextFast;
    else if (this.selected === prevMain) this.selected = nextMain;
    this.fast = nextFast;
    this.main = nextMain;
  }

  /** Both models installed: the roles are on. One missing: her old single-model ways. */
  ready(installed) {
    return Array.isArray(installed) && installed.includes(this.fast) && installed.includes(this.main);
  }

  isRole(model) {
    return model === this.fast || model === this.main;
  }

  /** Her chat model as the config says: 'auto' (and what older builds stored) means the roles. */
  isAuto(chatModel, installed = []) {
    return !chatModel || chatModel === 'auto' || this.isRole(chatModel) || LEGACY.includes(chatModel) || !installed.includes(chatModel);
  }

  mainActive() {
    return this.mainRuns > 0 || this.selected === this.main;
  }

  get auxiliary() {
    return this.isRole(this.selected) ? null : this.selected;
  }

  /** The model to ask now: the main one while it's hers, else the fast one (no swap for small things). */
  current() {
    return this.selected;
  }

  async see(messages, signal, numPredict = 500) {
    if (this.visionRunning || this.transition || this.mainActive() || this.auxiliary) throw new Error(VISION_BUSY);
    this.visionRunning = true;
    try {
      const loaded = await this.ollama.loadedModels(signal);
      if (!loaded || loaded.some((model) => model !== this.fast && !isNonBlockingOllamaModel(model))) throw new Error(VISION_BUSY);
      const restore = loaded.includes(this.fast);
      if (restore && !(await this.ollama.unload(this.fast))) throw new Error(VISION_BUSY);
      try {
        return await this.ollama.chat({ model: VISION, messages, numCtx: 4096, numPredict }, () => {}, signal);
      } finally {
        const released = await this.ollama.unload(VISION);
        if (restore && released) await this.ollama.warm(this.fast, -1);
      }
    } finally {
      this.visionRunning = false;
    }
  }

  async withModel(model, run, signal) {
    // already inside withModel for this very model (a bench model that is also her fast role): no second lock
    if (this.visionRunning && this.holding === model) return run();
    if (this.visionRunning || this.transition || this.mainRuns) throw new Error(VISION_BUSY);
    this.visionRunning = true;
    this.holding = model;
    try {
      const sidecar = typeof this.ollama.isSidecarModel === 'function' && this.ollama.isSidecarModel(model);
      const loaded = await this.ollama.loadedModels(signal);
      signal?.throwIfAborted();
      if (!loaded) {
        if (!sidecar) throw new Error('В Ollama занята память другой моделью.');
      } else {
        const blocking = loaded.filter((name) => !this.isRole(name) && !isAuxiliaryModel(name) && !isNonBlockingOllamaModel(name) && name !== this.selected && name !== model);
        if (blocking.length) {
          throw new Error(`В Ollama занята память другой моделью (${blocking.join(', ')}).`);
        }
        for (const name of loaded.filter((name) => name !== model && !isEmbeddingModel(name))) {
          if (!(await this.ollama.unload(name))) throw new Error('Не удалось освободить память Ollama.');
          if (this.selected === name) this.forget();
        }
      }
      signal?.throwIfAborted();
      if (model !== this.fast && typeof this.onBeforeHeavy === 'function') {
        await this.onBeforeHeavy(model);
      }
      this.selected = model;
      return await run();
    } finally {
      this.visionRunning = false;
      this.holding = null;
    }
  }

  /** 'main' selects 26B. 'fast' keeps the model already selected. */
  async use(role) {
    if (this.visionRunning) throw new Error(VISION_BUSY);
    if (this.transition) {
      await this.transition;
      return this.use(role);
    }
    if (role !== 'main') return this.current();
    if (!this.mainActive()) {
      this.transition = Promise.resolve().then(async () => {
        const loaded = typeof this.ollama.loadedModels === 'function' ? await this.ollama.loadedModels() : null;
        const toUnload = Array.isArray(loaded) ? loaded.filter((name) => name !== this.main) : [this.selected];
        for (const name of toUnload) {
          if (!(await this.ollama.unload(name))) throw new Error('Текущая модель не выгрузилась. Переключение остановлено.');
          if (this.selected === name) this.forget();
        }
        if (typeof this.onBeforeHeavy === 'function') await this.onBeforeHeavy(this.main);
        this.selected = this.main;
      });
      try {
        await this.transition;
      } finally {
        this.transition = null;
      }
      return this.main;
    }
    return this.main;
  }

  async runMain(run) {
    this.mainRuns++;
    try {
      return await run();
    } finally {
      this.mainRuns--;
    }
  }

  /** "быстрая модель": unload the selected heavy model and warm E4B. */
  async release() {
    if (this.visionRunning || this.mainRuns) return false;
    if (this.transition) {
      await this.transition;
      return this.release();
    }
    this.transition = Promise.resolve().then(async () => {
      if (this.selected !== this.fast && !(await this.ollama.unload(this.selected))) return false;
      this.forget();
      await this.ollama.warm(this.fast, -1);
      return true;
    });
    try {
      return await this.transition;
    } finally {
      this.transition = null;
    }
  }

  /** Everything was unloaded behind her back (ComfyUI, "освободи память"): no main one any more. */
  forget() {
    this.selected = this.fast;
  }
}

// Danyal's two buttons in the "Авто" picker (2026-12-10), only one at a time:
// ⚡ flash — Inkling answers alone: no Qwen and no cloud worker unless you name them yourself;
// 🧠 brain — Qwen takes every task but chat and the lightest asks, and runs with the T=3 loop.
const THINK_MODES = Object.freeze(['flash', 'brain']);
const LIGHT_CHARS = 40;
function thinkMode(cfg) {
  return THINK_MODES.includes(cfg?.thinkMode) ? cfg.thinkMode : '';
}
/** Which brain the mode wants for this turn: 'main', 'fast' or null (no mode: the usual auto rules). */
function modeBrain(mode, { said = '', smallTalk = false, explicitMain = false, explicitFast = false } = {}) {
  if (mode === 'flash') return explicitMain ? 'main' : 'fast';
  if (mode === 'brain') return (explicitFast || smallTalk || String(said || '').trim().length < LIGHT_CHARS) ? 'fast' : 'main';
  return null;
}

module.exports = { Brains, FAST, FAST_FALLBACK, MAIN, MAIN_FALLBACK, VISION, VISION_BUSY, LEGACY, RP_PROMPT, ANALYSIS_PREDICT, ANALYSIS_CHARS, THINK_MODES, isEmbeddingModel, isNonBlockingOllamaModel, wantsMain, wantsLocal, wantsFast, wantsAnalysis, analysisMode, isEmergency, rpCommand, withRp, thinkMode, modeBrain };
