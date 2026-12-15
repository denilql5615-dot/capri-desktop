#!/usr/bin/env node
'use strict';

// Builds the pointer index over NOMAD books (see src/main/library-index.js). Resumable: run it again after a stop.
//   node scripts/build-library-index.js [--books mdwiki_en_all,nhs.uk_en_medicines] [--out DIR] [--zim DIR] [--cpu]
//   node scripts/build-library-index.js --mark-stand-ins [--out DIR]   (an older index: stand-in pages → aliases)
//   node scripts/build-library-index.js --query "боль в груди отдаёт в руку|chest pain radiating to arm|angina" [--out DIR]

const path = require('node:path');
const lib = require('../src/main/library-index');

const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : fallback;
};
const has = (name) => process.argv.includes(`--${name}`);

const zimDir = arg('zim', 'D:\\Capri\\nomad\\zim');
const outDir = arg('out', 'D:\\Capri\\nomad\\library-index\\medicine');

(async () => {
  const query = arg('query');
  if (query) {
    const t = Date.now();
    const kiwix = require('../src/main/kiwix');
    const fullText = (q, books) => kiwix.search(q, { books, limit: 10, url: kiwix.LOCAL_URL });
    const res = await lib.searchIndex(query.split('|'), { dir: outDir, limit: Number(arg('limit', 6)), isFree: async () => true, fullText });
    console.log(JSON.stringify({ ms: Date.now() - t, ...res }, null, 2));
    return;
  }
  if (has('mark-stand-ins')) {
    let last = 0;
    const res = await lib.markStandIns(outDir, { onProgress: ({ done, total, marked }) => {
      if (Date.now() - last < 15000 && done < total) return;
      last = Date.now();
      console.log(`${done}/${total} · заглушек: ${marked}`);
    } });
    console.log('готово:', JSON.stringify(res));
    return;
  }
  const wanted = arg('books') ? arg('books').split(',') : lib.MEDICAL_BOOKS;
  const books = lib.pickBooks(zimDir, wanted);
  console.log('books:', books.map((b) => b.name).join(', '), '→', path.resolve(outDir));
  let last = 0;
  const meta = await lib.buildIndex({
    books, outDir, gpu: !has('cpu'),
    onProgress: ({ done, total, rate, etaSec }) => {
      if (Date.now() - last < 15000 && done < total) return;
      last = Date.now();
      console.log(`${done}/${total} · ${rate.toFixed(1)}/s · осталось ~${Math.round(etaSec / 60)} мин`);
    },
  });
  console.log('готово:', JSON.stringify(meta));
})().catch((e) => { console.error(e); process.exit(1); });
