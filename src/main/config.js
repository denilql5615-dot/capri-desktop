'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { app } = require('electron');

const DEFAULTS = {
  scale: 0.6,        // sprite scale, 0.6 ≈ 250px tall
  muted: false,
  volume: 0.7,
  lang: 'auto',      // 'auto' follows the system language, or 'fr' / 'en'
  displayId: null,   // null = primary display
  wander: true,      // random teleports when idle
  possess: true,     // now and then she dives into the window she sits on and takes it over
  visible: true,
  welcomed: false,   // she has introduced herself (her welcome panel)
  assistant: 'auto', // the coding assistant she watches: 'claude' or 'codex' ('auto': whichever has her hooks)
  linked: false,     // a Claude Code event has reached her at least once
  chatModel: 'auto', // 'auto': her two brains (brains.js), the fast E4B and the main 26B; else one model by name
  localThinkingEffort: {}, // per-model thinking effort overrides, e.g. { e4b: 'false', '26b': 'false', qwen4: 'high', inkling: 'low' }
  thinkMode: '', // ⚡ 'flash' (Inkling alone) or 🧠 'brain' (Qwen first, T=3 loop) from the "Авто" picker; '' = usual auto
  rp: false,         // roleplay mode: an explicit-style prompt added to her own chat (brains.js), never to work or emergencies
  brainShadow: false, // passive brain shadow observer for local chat only; off by default
  brainVerdictJudge: 'off', // 'off' | 'shadow' (E4B verdict only counted) | 'active' (E4B PLUS/MINUS verifies the held turn)
  brainInfluence: 'off', // 'off' | 'reassessment' | 'ab' (Stage 6 channel influence; off by default)
  brainInfluenceAbStart: '2026-11-18', // first experiment day (group B, UTC+5) when brainInfluence is 'ab'
  routerJournal: 'off', // 'off' | 'on' (Stage 7a router decision & outcome journal; off by default)
  memoryRootLookup: 'off', // 'off' | 'on' (approved offline NOMAD root lookup in normal chat; off by default)
  searxUrl: 'http://192.168.0.107:8888', // her web search (web.js): our SearXNG on the home server, out through Proton on the PC
  capriBrowser: 'auto', // her browser (browser.js): 'auto' = your Windows default, or a name (LibreWolf, Brave…), or a path to an exe
  capriBrowserProfile: '', // a profile folder of yours for her (e.g. Camoufox MAIN); '' = her own profile per browser
  capriBrowserProfileName: '', // its name, for the tray
  capriBrowserPort: 19339, // the control port she attaches to on 127.0.0.1 when that profile's browser runs
  // her Tor node (tor.js): asked "через тор" — tor.exe here, her own Camoufox profile TOR, its own window
  tor: true,
  torExe: 'D:\\Capri\\tools\\tor\\tor\\tor.exe',
  torrc: 'D:\\Capri\\tools\\tor\\torrc',
  torLog: 'D:\\Capri\\tools\\tor\\state\\notice.log',
  torSocksPort: 9050,
  torBrowserPort: 9340,
  torProfile: '', // '' = <her data folder>/tor-profile
  torIsolator: 'off', // 'off' | 'on' (Docker Tor isolator v0; off by default)
  torSafe: 'off', // 'off' | 'on' (encrypted age safe for Tor isolator findings; off by default)
  torSafeDir: 'D:\\Capri\\tor-safe', // encrypted Tor safe directory (must stay off C: due to VSS)
  showNsfw: false,   // optional visibility of 18+ modes, galleries and histories in UI
  webMode: 'search', // 'search' = SearXNG + plain reading, browser for the rest; 'browser' = everything through the browser
  provider: 'ollama', // who answers her chat: a key of llm.js PROVIDERS
  apiKeys: {},       // { openai: 'sk-...' }, else the provider's env variable
  customUrl: '',     // the 'custom' provider: any OpenAI-compatible base URL (http://host:port/v1)
  claudeCwd: null,   // the folder Claude Code works in (null: your home folder)
  workDir: null,     // where Claude and Codex, named in her chat, make things for you (null: Documents/Capri)
  userName: '',      // what she calls you
  persona: '',       // how you want her, in your words (her chat)
  myLines: [],       // lines of yours she says now and then, with hers
  memories: [],      // things you asked her to remember (her chat)
  claudeMode: 'bypassPermissions', // Claude Code's permission mode in her chat: 'bypassPermissions' runs anything, 'acceptEdits' edits without asking, 'default' only reads
  claude: true,      // she watches Claude Code (off: she just keeps you company, no word of it)
  agyTurbo: true,    // Turbo mode: ignore hook permission_prompt alerts, react only to thinking/work and final Stop answer
  rest: 'corner',    // where she rests when nothing's going on: 'corner', or 'taskbar' (sitting on it)
  theme: 'nightcity', // her windows: 'nightcity' (the cyberpunk.net HUD), 'classic' (her first ones, violet) or 'arasaka' (Arasaka × Nothing)
  motion: 'auto',    // her animations: 'auto' (like Windows' animation effects), 'full' or 'reduced'
  motionAsked: false, // she asked once, Windows' animations being off, whether to move anyway
  render: 'auto',   // how her window is drawn: 'auto', 'gl' (OpenGL) or 'software' (no graphics card), for PCs that show it black
  follow: true,      // with several screens, she follows the pointer to the one you're on
  jealous: true,     // she gets jealous when she sees you on another AI (bond.js)
  closePages: true,  // jealous, she closes their pages in your browser, and pages to download them
  reminders: [],     // the reminders she keeps: [{ id, at, text, made }] (reminders.js)
  bond: null,        // how close she is to you: { xp, first, last, days, streak, caps } (bond.js)
  pcReact: true,     // she reacts to your PC: the processor at full tilt, the battery, the network, a USB stick, a game (pc.js)
  watchScreen: false, // she looks at your screen now and then and says something about it (look.js)
  lookAsked: false,  // she told you what looking means (where the picture goes) and you said yes
  // her voice (speech.js): Ctrl+Alt+V and you talk, her ears write it down, her own voice says the answer
  voice: {
    stt: true,
    // what hears you: 'ears' (ears/: GigaAM-Multilingual-v2 + voices, sounds, emotions, on the processor) or
    // 'whisper' (the old local server below, only if you pick it: it is not started otherwise)
    sttEngine: 'ears',
    earsDir: 'D:\\Capri\\models\\ears',
    earsPort: 8766,
    sttUrl: 'http://127.0.0.1:8765/v1', // local Whisper (services/whisper-server), with sttEngine 'whisper'
    sttModel: 'large-v3-turbo',
    sttLang: 'ru',
    // what Whisper should expect (its initial prompt): plain phrases with the names in them, as you say
    // them. Not a list of names: given one, it turns a short "да" into a whole command (speech.js).
    sttPrompt: 'Привет. Открой ютуб. Который час? Да. Нет. Давай, на час. Пусть Клод глянет, а Кодекс сделает таблицу.',
    // she listens for her name ("Альтаир, …") all the time, through her ears on this PC only: off until you say so
    wake: false,
    tts: true,
    // what speaks: 'altair' (voice/: her own voice, Qwen3-TTS 1.7B Q4 in llama.cpp cloning
    // models/voice/altair_ref.wav; stops after ttsIdleMin quiet minutes to free the GPU) or 'voicestudio'
    ttsEngine: 'altair',
    ttsIdleMin: 20,
    ttsUrl: 'http://127.0.0.1:3900/v1', // local VoiceStudio, with ttsEngine 'voicestudio'
    ttsModel: 'tts-1',
    ttsVoice: 'capri_dry',
  },
  // the phone bridge (phone.js): the Android app talks to her over the home network or ALTAI:RE link
  privateVaultDir: '',
  phone: { enabled: false, port: 8770 },
  phoneToken: null,  // the phone's key, encrypted with your Windows account (setup.sealKey)
  telegramToken: null,
  telegramChatId: null,
  router: true, // her router (router.js) sorts what you say and how hard; false: keywords only
  departments: { medicine: 'medgemma' }, // local Auto: medgemma | main (Qwen) | fast (Inkling) | off
  // which engine runs Inkling: 'turbo' (llama-server, inkling-turbo.js) or 'polystrata' (polystrata.js, ~27%
  // faster on long answers; only with the engine built with token probabilities, else Turbo all the same).
  // PolyStrata by default since the night bench 2026-12-08 (64K, requant q5_k + loop-bf16)
  inklingEngine: 'polystrata',
  morningBrief: { enabled: true, time: '09:00', last: null }, // your day, said each morning (brief.js)
  vaultChats: true, // your talks with her in <vault>/Сырьё/Чаты, what Claude/Codex made in <vault>/Результаты
  vaultSearch: true, // her web search log in <vault>/Сырьё/Поиск: question, where, results, pages read, answer
  computerWorker: 'claude', // who drives the PC when no one is named: 'claude', 'codex' or 'capri' (her own agent)
  pimAccounts: [],
  pimSecrets: {},
  pimMcpPort: 47824,
  webMcp: true, // her web for your agents (web-mcp.js): search and read through her browser nodes
  webMcpPort: 47825,
  libraryIndexDir: 'D:\\Capri\\nomad\\library-index\\medicine', // pointer cards into NOMAD books (library-index.js)
  kiwixUrl: 'http://192.168.0.107:8090', // NOMAD's offline libraries on the home server (kiwix.js): the root of her knowledge
  agyAppPort: 8793, // the Antigravity app's DevTools port (agy-app.js)
  // the one rector of an ordinary /council: 'opus' | 'sol' | 'agy-neon-high' | 'web-neon', or 'auto' (the
  // seat with the most quota left, checked before the start; council.pickRector)
  councilRector: 'auto',
  geminiAdviser: true, // Gemini as an adviser (gemini.js): ask_gemini for her and your agents, on your account in MAIN
  pimMcpToken: null,
};

const OLD_PROMPT = 'Капри, Клод, Кодекс. Клод, собери документ в docx. Кодекс, сделай таблицу. Капри, открой YouTube.';

let cache = null;

function file() {
  return path.join(app.getPath('userData'), 'config.json');
}

function load(fresh = false) {
  if (cache && !fresh) return cache;
  try {
    const saved = JSON.parse(fs.readFileSync(file(), 'utf8'));
    // a voice or phone setting added later gets its default
    cache = { ...DEFAULTS, ...saved, voice: { ...DEFAULTS.voice, ...saved.voice }, phone: { ...DEFAULTS.phone, ...saved.phone } };
    // the first prompt, a list of names, made Whisper invent commands: replaced unless you wrote your own
    if (cache.voice.sttPrompt === OLD_PROMPT) cache.voice.sttPrompt = DEFAULTS.voice.sttPrompt;
  } catch {
    cache = { ...DEFAULTS };
  }
  return cache;
}

function save(patch) {
  cache = { ...load(), ...patch };
  try {
    fs.mkdirSync(path.dirname(file()), { recursive: true });
    fs.writeFileSync(file(), JSON.stringify(cache, null, 2));
  } catch (err) {
    console.error('[capri] could not save config:', err.message);
  }
  return cache;
}

module.exports = { load, save, file, DEFAULTS };
