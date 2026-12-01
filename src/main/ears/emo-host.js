'use strict';

// emotion2vec+ base in its own process: onnxruntime-node and sherpa-onnx each bring their own
// onnxruntime.dll (1.27 vs 1.28), and one process can't hold both. Messages in: { id, samples } (Float32Array,
// 16 kHz); out: { id, logits } or { id, error }. The first message is { load: dir }.

const path = require('node:path');

let session = null;
let ort = null;
let queue = Promise.resolve();

process.on('disconnect', () => process.exit(0)); // the ears process went away: so does this one
process.on('message', (msg) => {
  queue = queue.then(() => handle(msg)).catch((err) => process.send?.({ id: msg?.id, error: err.message }));
});

async function handle(msg) {
  if (msg.load) {
    ort = require('onnxruntime-node');
    session = await ort.InferenceSession.create(path.join(msg.load, 'model.onnx'), {
      intraOpNumThreads: msg.threads || 2, graphOptimizationLevel: 'all',
    });
    // one short run so the first real phrase doesn't pay for the graph warm-up (3.5 s measured)
    await session.run({ wav: new ort.Tensor('float32', new Float32Array(16000), [1, 16000]) });
    process.send({ loaded: true, labels: require(path.join(msg.load, 'labels.json')) });
    return;
  }
  if (!session) throw new Error('emotion model not loaded');
  const samples = msg.samples instanceof Float32Array ? msg.samples : Float32Array.from(msg.samples);
  const out = await session.run({ wav: new ort.Tensor('float32', samples, [1, samples.length]) });
  process.send({ id: msg.id, logits: Array.from(out.logits.data) });
}
