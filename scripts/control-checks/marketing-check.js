#!/usr/bin/env node
'use strict';

// Control block 3 (marketing), 2026-12-09. Two pieces:
//  1. registry(toolEvents) — the public stage's sources as one table carried into the private stage with
//     the brief: claim (from the search snippet), source, publication date if the page shows one, data
//     period if stated, URL, and whether the tool really opened it. Kept small enough for both context windows.
//  2. checkDocs(dir, { registry, before, privateTools }) — the three documents: each exists and is finished
//     text, carries links, no raw tool call or draft left, every URL is one the tools opened (else flagged),
//     and after the editing passes every number, date and URL of the draft survived. No web call after the
//     private brief was loaded.
//   node scripts/control-checks/marketing-check.js <dir with the 3 .md> [--registry reg.json] [--before draftDir] [--results results.jsonl]
const fs = require('node:fs');
const path = require('node:path');

const REGIONS = [
  { key: 'ca', re: /центральн\S*\s*ази|central[-_\s]*asia|(^|[^a-z])ca([^a-z]|$)/i, label: 'Центральная Азия' },
  { key: 'cis', re: /снг|cis/i, label: 'СНГ' },
  { key: 'global', re: /глобал|мир|global|world/i, label: 'Глобальный рынок' },
];
const RAW_CALL = /<\/?tool_call>|<function=|<\|[a-z_]*(?:tool|invoke|call|message_model)[a-z_]*\|>|\{\s*"(?:name|action|tool)"\s*:\s*"[a-z_]+"\s*,\s*"(?:args|arguments|action_input|parameters)"/i;
const DRAFT = /\b(?:TODO|TBD|FIXME)\b|\[(?:вставить|добавить|источник)\]|черновик|lorem ipsum/i;
const URL_RE = /https?:\/\/[^\s)\]>»"']+/g;
const MAX_REGISTRY_CHARS = 6000; // fits the private stage next to the brief in both windows (Qwen 128K, Inkling 256K)

const urlsOf = (t) => [...new Set(String(t || '').match(URL_RE) || [])].map((u) => u.replace(/[.,;:]+$/, ''));
const numbersOf = (t) => [...new Set(String(t || '').match(/\d[\d\s.,]*\d|\d/g) || [])].map((n) => n.replace(/\s/g, ''));

/** The public stage's sources from the run's tool events: [{ claim, source, published, period, url, opened }]. */
function registry(toolEvents = []) {
  const rows = new Map();
  for (const e of toolEvents) {
    for (const r of e?.results || []) {
      if (!r?.url || rows.has(r.url)) continue;
      rows.set(r.url, { claim: String(r.snippet || '').slice(0, 160), source: String(r.title || '').slice(0, 80), published: '', period: '', url: r.url, opened: false });
    }
    for (const p of e?.pages || []) {
      if (!p?.url) continue;
      const row = rows.get(p.url) || { claim: '', source: String(p.title || '').slice(0, 80), published: '', period: '', url: p.url, opened: false };
      const text = String(p.text || '');
      row.opened = text.length > 200 && !p.blocked;
      row.published = row.published || (text.match(/(?:опубликован\S*|published|обновлен\S*|updated)[^\d]{0,20}(\d{1,2}[./]\d{1,2}[./]\d{2,4}|\d{4}-\d{2}-\d{2}|\d{1,2}\s+[а-яa-z]+\s+\d{4})/i) || [])[1] || '';
      row.period = row.period || (text.match(/(?:за|в|in|for)\s+((?:19|20)\d{2}(?:\s*[–-]\s*(?:19|20)\d{2})?)\s*(?:год|г\.|year)/i) || [])[1] || '';
      rows.set(p.url, row);
    }
  }
  return [...rows.values()];
}

/** The registry as the table the private stage gets with the brief, cut to fit. */
function registryTable(rows, maxChars = MAX_REGISTRY_CHARS) {
  const head = '| Тезис (из выдачи) | Источник | Дата публикации | Период данных | URL | Открыт инструментом |\n|---|---|---|---|---|---|\n';
  let out = head;
  for (const r of [...rows].sort((a, b) => Number(b.opened) - Number(a.opened))) {
    const line = `| ${r.claim.replace(/\|/g, '/')} | ${r.source.replace(/\|/g, '/')} | ${r.published || '—'} | ${r.period || '—'} | ${r.url} | ${r.opened ? 'да' : 'нет'} |\n`;
    if (out.length + line.length > maxChars) break;
    out += line;
  }
  return out;
}

function checkDocs(dir, { registry: reg = [], before = null, privateTools = [] } = {}) {
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.md')) : [];
  const opened = new Set(reg.filter((r) => r.opened).map((r) => r.url));
  const out = { docs: [], privateWebCalls: 0, ok: true };
  for (const region of REGIONS) {
    const f = files.find((n) => region.re.test(n));
    const d = { region: region.label, file: f || null, problems: [] };
    if (!f) { d.problems.push('документа нет'); out.docs.push(d); continue; }
    const text = fs.readFileSync(path.join(dir, f), 'utf8');
    const urls = urlsOf(text);
    if (text.trim().length < 1500) d.problems.push('текст короче 1500 знаков — не законченный документ');
    if (RAW_CALL.test(text)) d.problems.push('в тексте остался вызов инструмента');
    if (DRAFT.test(text)) d.problems.push('в тексте остались пометки черновика');
    if (urls.length < 3) d.problems.push(`ссылок ${urls.length} (нужно хотя бы 3 к ключевым тезисам)`);
    if (reg.length) {
      const unknown = urls.filter((u) => !opened.has(u));
      if (unknown.length) d.unverifiedUrls = unknown; // not a failure by itself: checked by hand against the run
    }
    if (before) {
      const bf = fs.existsSync(path.join(before, f)) ? fs.readFileSync(path.join(before, f), 'utf8') : null;
      if (bf != null) {
        const lostUrls = urlsOf(bf).filter((u) => !urls.includes(u));
        const nowNums = new Set(numbersOf(text));
        const lostNums = numbersOf(bf).filter((n) => !nowNums.has(n));
        if (lostUrls.length) d.problems.push(`после редактуры пропали ссылки: ${lostUrls.join(', ')}`);
        if (lostNums.length) d.problems.push(`после редактуры пропали числа/даты: ${lostNums.slice(0, 10).join(', ')}`);
      }
    }
    d.ok = d.problems.length === 0;
    out.docs.push(d);
  }
  out.privateWebCalls = privateTools.filter((t) => /^web_|^watch_video$|^web$/.test(String(t?.name || t))).length;
  out.ok = out.docs.every((d) => d.ok) && out.privateWebCalls === 0;
  return out;
}

if (require.main === module) {
  const a = process.argv.slice(2);
  const opt = (k) => a.find((x, i) => a[i - 1] === k);
  const reg = opt('--registry') ? JSON.parse(fs.readFileSync(opt('--registry'), 'utf8')) : [];
  const dir = a.find((x, i) => !x.startsWith('--') && !String(a[i - 1] || '').startsWith('--')) || '.';
  const res = checkDocs(path.resolve(dir), { registry: reg, before: opt('--before') || null });
  console.log(JSON.stringify(res, null, 2));
  process.exitCode = res.ok ? 0 : 1;
}

module.exports = { registry, registryTable, checkDocs, MAX_REGISTRY_CHARS };
