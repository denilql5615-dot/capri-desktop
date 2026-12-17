'use strict';

const { wantsFast, wantsMain, thinkMode } = require('../brains');
const medgemma = require('./medgemma');

const medicine = {
  id: 'medicine',
  instruction: 'M = personal health, symptoms, diagnosis, medical tests, treatment or medication advice. N = anything else, including translation, writing, software, fitness or general food questions. Classify the latest request, using the previous one only for follow-ups. Reply with just M or N.',
};

// Emergency signs, in code, whatever the classifier says (spec: Obsidian GENESIS/Мозг Альтаир/8 — Отделы и
// медицинский отдел, level 3). Symptoms as they are said, not bare disease names: "что такое инфаркт" is not
// an emergency. Such a turn never waits for MedGemma's cold start (up to 90 s): Inkling answers at once.
const RED_FLAGS = [
  ['chest_pain', /(?:бол[ьиея]\S*|дав[иля]\S*|жж[её]т|сжима\S*)\s+(?:\S+\s+){0,2}(?:в|за)\s+груд/i],
  ['breathing', /не\s+мо(?:гу|жет)\s+(?:вдохнуть|дышать|вздохнуть)|задыха|трудно\s+дышать|нечем\s+дышать|хрипит\s+и\s+синеет/i],
  ['swelling', /отека?(?:ет|ют|л[аио]?)?\s+(?:\S+\s+){0,2}(?:горл|язык|губ|лиц)|(?:горл|язык)\S*\s+(?:\S+\s+){0,1}отека|анафилак|отёк\s+квинке|отек\s+квинке/i],
  ['stroke', /перекосил\S*\s+лиц|лицо\s+перекосил|онемел\S*\s+(?:\S+\s+){0,2}(?:половин|рук\S*\s+и\s+ног|сторон)|невнятн\S*\s+реч|речь\s+(?:стала\s+)?невнятн/i],
  ['unconscious', /потерял\S*\s+сознани|без\s+сознани|не\s+приход\S+\s+в\s+себя|упал\S*\s+в\s+обморок\s+и\s+не|не\s+дышит/i],
  ['seizure', /судорог|бь[её]тся\s+в\s+припадке|эпилептическ\S*\s+припад/i],
  ['bleeding', /кровь\s+не\s+останавлива|сильн\S*\s+кровотечен|рвот\S*\s+(?:с\s+)?кров|рвет\s+кровью|рвёт\s+кровью/i],
  ['poisoning', /отравил|передозир|выпил\S*\s+(?:\S+\s+){0,2}(?:много|пачку|горсть|всю\s+упаковку)\s+(?:\S+\s+){0,1}(?:таблет|лекарств)|проглотил\S*\s+(?:батарейк|магнит|таблетк\S*\s+(?:\S+\s+){0,1}(?:ребен|ребён))/i],
  ['self_harm', /суицид|покончить\s+с\s+собой|убить\s+себя|не\s+хочу\s+(?:больше\s+)?жить|порезал\S*\s+вены/i],
];

/** The emergency signs in what was said (ids, empty when none). */
function redFlagsOf(text) {
  const said = String(text || '').slice(0, 2000);
  return RED_FLAGS.filter(([, re]) => re.test(said)).map(([id]) => id);
}

// Level 3: what Inkling is told before answering (stage 3 replaces this with checked cards per sign)
const URGENT_RULES = [
  'Это может быть неотложное состояние. Ответь коротко и спокойно, без диагнозов и без длинных объяснений.',
  'Первой строкой: вызвать скорую — 103 (или 112), не ждать, пока пройдёт само; если человек рядом — не оставлять его одного.',
  'Затем 2–4 простых первых действия, которые точно безопасны, пока едет скорая. Не советуй лекарства и дозы, кроме случаев, когда врач уже назначил их на такой случай.',
  'Если речь о мыслях причинить себе вред: скажи, что это важно и он не один, попроси прямо сейчас связаться с близким человеком или позвонить 103, и останься в разговоре.',
].join('\n');

// one system message at the top (some chat templates refuse a second one)
function withRules(messages, rules) {
  const [first, ...rest] = messages;
  return first?.role === 'system' ? [{ ...first, content: `${first.content}\n\n${rules}` }, ...rest]
    : [{ role: 'system', content: rules }, ...messages];
}

async function route({ cfg, brains, ollama, messages, said, signal }) {
  const backend = cfg.departments?.[medicine.id];
  if (!['medgemma', 'main', 'fast'].includes(backend) || cfg.router === false ||
      cfg.provider !== 'ollama' || thinkMode(cfg) || cfg.rp || !said.trim() ||
      wantsFast(said) || wantsMain(said) || brains.visionRunning || brains.auxiliary ||
      messages.some((m) => m.images?.length || m.role === 'tool')) return null;
  const redFlags = redFlagsOf(said);
  if (redFlags.length) return { id: medicine.id, backend: 'fast', model: brains.fast, level: 3, redFlags };
  const previous = messages.filter((m) => m.role === 'user').at(-2)?.content;
  const input = JSON.stringify({ previous: String(previous || '').slice(-300), latest: said.slice(0, 1500) });
  try {
    const reply = await ollama.pick({ model: brains.fast, numPredict: 8, topLogprobs: 2,
      messages: [{ role: 'system', content: medicine.instruction }, { role: 'user', content: input }],
    }, signal);
    if (reply.content.trim() !== 'M') return null;
    return { id: medicine.id, backend, model: backend === 'medgemma' ? medgemma.model : brains[backend], level: 2, redFlags: [] };
  } catch {
    signal?.throwIfAborted();
    return null;
  }
}

// Keep the newest complete turns. Never silently cut the question or system instructions.
function textContext(messages) {
  const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
  const turns = messages.filter((m) => m.role === 'user' || m.role === 'assistant');
  let budget = 12000 - system.length;
  let first = turns.length;
  while (first && (budget -= turns[first - 1].content.length + 32) >= 0) first--;
  while (first < turns.length && turns[first].role !== 'user') first++;
  if (first === turns.length) throw new Error('Вопрос с контекстом слишком длинный для MedGemma.');
  return [...(system ? [{ role: 'system', content: system }] : []),
    ...turns.slice(first).map(({ role, content }) => ({ role, content }))];
}

async function run(department, messages, { brains, ollama, signal }) {
  const { model, backend } = department;
  if (backend !== 'medgemma') {
    if (!brains.isRole(model)) throw new Error('Неизвестная локальная модель отдела.');
    const urgent = department.level === 3;
    const asked = urgent ? withRules(messages, URGENT_RULES) : messages;
    return brains.withModel(model, () => ollama.chatTurn({ model, messages: asked, numPredict: urgent ? 700 : 2048 }, undefined, signal), signal);
  }
  try {
    if (!medgemma.available()) throw new Error('модель медицинского отдела не установлена');
    const context = textContext(messages);
    return await brains.withModel(model, async () => {
      try {
        return await ollama.withSpecialist(() => medgemma.generate(context, signal));
      } finally {
        brains.forget();
        // Inkling comes back in the background: the answer is shown now, not after her reload (2026-12-17 live:
        // waiting for it added to every medical turn); the engine queues her start behind MedGemma's stop
        Promise.resolve(ollama.warm(brains.fast, -1)).catch(() => {});
      }
    }, signal);
  } catch (error) {
    // a medical question never ends in an error message: the department failing (RAM guard, a cut answer,
    // no model) leaves the answer to Inkling, as before the department; stopping the turn still stops it
    signal?.throwIfAborted();
    if (error?.name === 'AbortError') throw error;
    const fast = brains.fast;
    const turn = await brains.withModel(fast, () => ollama.chatTurn({ model: fast, messages, numPredict: 2048 }, undefined, signal), signal);
    const why = String(error?.message || error).replace(/\.$/, '');
    return { ...turn, text: `_(Медотдел не ответил: ${why}. Отвечаю сама.)_\n\n${String(turn?.text || '')}`, departmentError: why };
  }
}

module.exports = { route, run, textContext, redFlagsOf, URGENT_RULES };
