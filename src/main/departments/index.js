'use strict';

const { wantsFast, wantsMain, thinkMode } = require('../brains');
const medgemma = require('./medgemma');

const medicine = {
  id: 'medicine',
  instruction: 'M = personal health, symptoms, diagnosis, medical tests, treatment or medication advice. N = anything else, including translation, writing, software, fitness or general food questions. Classify the latest request, using the previous one only for follow-ups. Reply with just M or N.',
};

async function route({ cfg, brains, ollama, messages, said, signal }) {
  const backend = cfg.departments?.[medicine.id];
  if (!['medgemma', 'main', 'fast'].includes(backend) || cfg.router === false ||
      cfg.provider !== 'ollama' || thinkMode(cfg) || cfg.rp || !said.trim() ||
      wantsFast(said) || wantsMain(said) || brains.visionRunning || brains.auxiliary ||
      messages.some((m) => m.images?.length || m.role === 'tool')) return null;
  const previous = messages.filter((m) => m.role === 'user').at(-2)?.content;
  const input = JSON.stringify({ previous: String(previous || '').slice(-300), latest: said.slice(0, 1500) });
  try {
    const reply = await ollama.pick({ model: brains.fast, numPredict: 8, topLogprobs: 2,
      messages: [{ role: 'system', content: medicine.instruction }, { role: 'user', content: input }],
    }, signal);
    if (reply.content.trim() !== 'M') return null;
    return { id: medicine.id, backend, model: backend === 'medgemma' ? medgemma.model : brains[backend] };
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
    return brains.withModel(model, () => ollama.chatTurn({ model, messages, numPredict: 2048 }, undefined, signal), signal);
  }
  if (!medgemma.available()) throw new Error('Модель медицинского отдела не установлена.');
  const context = textContext(messages);
  return brains.withModel(model, async () => {
    try {
      return await ollama.withSpecialist(() => medgemma.generate(context, signal));
    } finally {
      brains.forget();
      await ollama.warm(brains.fast, -1);
    }
  }, signal);
}

module.exports = { route, run, textContext };
