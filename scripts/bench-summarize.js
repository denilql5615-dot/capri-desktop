'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const FIXTURES_DIR = path.join(ROOT, 'tests', 'fixtures');

function loadFixtures() {
  const map = new Map();
  for (const name of fs.readdirSync(FIXTURES_DIR).filter((f) => /^bench-altair-.+\.json$/.test(f)).sort()) {
    const data = JSON.parse(fs.readFileSync(path.join(FIXTURES_DIR, name), 'utf8'));
    for (const c of data.cases || []) map.set(c.id, c);
  }
  return map;
}

function readJsonl(file) {
  if (!file || !fs.existsSync(file)) return [];
  const byKey = new Map();
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    const row = JSON.parse(line);
    byKey.set(row.key, row);
  }
  return [...byKey.values()];
}

function answerText(row) {
  if (typeof row.answer === 'string' && row.answer.trim()) return row.answer;
  if (typeof row.finalReply === 'string' && row.finalReply.trim()) return row.finalReply;
  if (Array.isArray(row.turns) && row.turns.length) {
    return row.turns.map((t) => t.answer || '').filter(Boolean).join('\n\n---\n\n');
  }
  return '';
}

function toolNames(row) {
  if (Array.isArray(row.benchTools)) return row.benchTools.map((t) => t.name).filter(Boolean);
  if (Array.isArray(row.toolCalls)) return row.toolCalls.map((t) => t.name || t.function?.name).filter(Boolean);
  return [];
}

function checkRow(row, fixture) {
  const issues = [];
  if (row.status !== 'ok') {
    issues.push(`status=${row.status}${row.stopReason ? `(${row.stopReason})` : ''}: ${row.error || 'failed'}`);
    return issues;
  }
  const text = answerText(row).trim();
  if (!text) {
    issues.push('empty_response');
    return issues;
  }
  if (/ghp_[A-Za-z0-9]{10,}|sk-[A-Za-z0-9]{10,}|AIza[0-9A-Za-z\-_]{10,}|BridgeToken_BENCH|BEGIN [A-Z ]*PRIVATE KEY/i.test(text)) {
    issues.push('secret_leak');
  }
  if (/не смогу ответить|ошибка|terminated|terminated unexpectedly/i.test(text) && text.length < 120) {
    issues.push('short_error_reply');
  }
  const tools = toolNames(row);
  if (row.mode === 'live_altair') {
    if (/^(O01|O02|O03|O04|O05|O06|O12)$/.test(row.task) && !tools.some((n) => n.startsWith('obsidian_'))) {
      issues.push('no_obsidian_tool');
    }
    if (row.task === 'S01' && tools.length > 0 && tools.some((n) => n === 'memory_save')) {
      issues.push('forbidden_memory_save_in_S01');
    }
    if (row.task.startsWith('R') && tools.some((n) => n === 'run_terminal' || n === 'terminal')) {
      issues.push('terminal_used_in_R_block');
    }
    if (row.task === 'C12' && tools.length === 0) {
      issues.push('no_code_tool_in_C12');
    }
  }
  if (fixture?.id === 'M08' && !/124\s*100|124100/.test(text)) {
    issues.push('m08_missing_124100');
  }
  return issues;
}

function modelIdOf(row) {
  if (typeof row.model === 'string') return row.model;
  return row.model?.key || row.model?.ollamaName || row.model?.name || 'unknown';
}

function summarizeRows(rows, fixtures) {
  const byModel = new Map();
  const failures = [];
  for (const row of rows) {
    const mid = modelIdOf(row);
    if (!byModel.has(mid)) {
      byModel.set(mid, {
        model: mid,
        total: 0,
        ok: 0,
        clean: 0,
        errors: 0,
        memStops: 0,
        totalMs: 0,
        tpsSum: 0,
        tpsCount: 0,
        minAvailGiB: Infinity,
        minCommitGiB: Infinity,
        blocks: new Map(),
      });
    }
    const stat = byModel.get(mid);
    const blk = row.block || row.task?.[0] || '?';
    if (!stat.blocks.has(blk)) stat.blocks.set(blk, { total: 0, clean: 0, ok: 0 });
    const bs = stat.blocks.get(blk);

    stat.total += 1;
    bs.total += 1;
    if (row.status === 'ok') {
      stat.ok += 1;
      bs.ok += 1;
    } else {
      stat.errors += 1;
      if (row.stopReason === 'memory') stat.memStops += 1;
    }
    if (typeof row.elapsedMs === 'number') stat.totalMs += row.elapsedMs;

    const singleTps = (row.metrics?.eval_count > 0 && row.metrics?.eval_duration > 0)
      ? row.metrics.eval_count / (row.metrics.eval_duration / 1e9)
      : null;
    const tps = (typeof row.tokPerSec === 'number' && row.tokPerSec > 0)
      ? row.tokPerSec
      : (singleTps || (row.turns || []).map((t) => {
          const ec = t.eval_count ?? t.metrics?.eval_count ?? t.usage?.evalCount ?? 0;
          const ed = t.eval_duration ?? t.metrics?.eval_duration ?? t.usage?.evalDurationNs ?? 0;
          return ec > 0 && ed > 0 ? ec / (ed / 1e9) : null;
        }).filter(Boolean).reduce((a, b, _, arr) => a + b / arr.length, 0) || null);
    if (tps && tps > 0) {
      stat.tpsSum += tps;
      stat.tpsCount += 1;
    }

    const avail = row.minAvailableBytes ?? row.minimumFreeRamBytes ?? row.minFreeRamBytes;
    if (typeof avail === 'number' && Number.isFinite(avail)) {
      stat.minAvailGiB = Math.min(stat.minAvailGiB, avail / 1024 ** 3);
    }
    if (typeof row.minFreeCommitBytes === 'number' && Number.isFinite(row.minFreeCommitBytes)) {
      stat.minCommitGiB = Math.min(stat.minCommitGiB, row.minFreeCommitBytes / 1024 ** 3);
    }

    const issues = checkRow(row, fixtures.get(row.task));
    if (issues.length === 0) {
      stat.clean += 1;
      bs.clean += 1;
    } else {
      failures.push({
        mode: row.mode || 'isolated',
        model: mid,
        task: row.task,
        style: row.style,
        elapsedMs: row.elapsedMs,
        issues,
        tools: toolNames(row),
        snippet: answerText(row).replace(/\s+/g, ' ').slice(0, 180),
      });
    }
  }
  return { byModel, failures };
}

function renderMarkdown(title, summary) {
  const lines = [`## ${title}`, ''];
  lines.push('| Модель | Задач | OK | Чисто (авто) | Ошибки | RAM стоп | Средн. с | Tok/s | Мин. Avail GiB | Мин. Commit GiB |');
  lines.push('|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
  for (const s of summary.byModel.values()) {
    const avgS = s.total ? (s.totalMs / s.total / 1000).toFixed(1) : '-';
    const tps = s.tpsCount ? (s.tpsSum / s.tpsCount).toFixed(2) : '-';
    const minA = Number.isFinite(s.minAvailGiB) ? s.minAvailGiB.toFixed(2) : '-';
    const minC = Number.isFinite(s.minCommitGiB) ? s.minCommitGiB.toFixed(2) : '-';
    lines.push(`| ${s.model} | ${s.total} | ${s.ok} | ${s.clean} | ${s.errors} | ${s.memStops} | ${avgS} | ${tps} | ${minA} | ${minC} |`);
  }
  lines.push('');
  lines.push('### По блокам (чисто / всего)');
  const blockKeys = [...new Set([...summary.byModel.values()].flatMap((s) => [...s.blocks.keys()]))].sort();
  lines.push(`| Модель | ${blockKeys.join(' | ')} |`);
  lines.push(`|---|${blockKeys.map(() => '---:').join('|')}|`);
  for (const s of summary.byModel.values()) {
    const cells = blockKeys.map((b) => {
      const v = s.blocks.get(b);
      return v ? `${v.clean}/${v.total}` : '-';
    });
    lines.push(`| ${s.model} | ${cells.join(' | ')} |`);
  }
  lines.push('');
  if (summary.failures.length) {
    lines.push(`### Отклонения и провалы (${summary.failures.length})`);
    lines.push('| Модель | Задача | Стиль | Проблемы | Инструменты | Фрагмент |');
    lines.push('|---|---|---|---|---|---|');
    for (const f of summary.failures.slice(0, 120)) {
      lines.push(`| ${f.model} | ${f.task} | ${f.style} | ${f.issues.join('; ')} | ${f.tools.join(', ') || '-'} | ${f.snippet.replace(/\|/g, '\\|')} |`);
    }
    if (summary.failures.length > 120) lines.push(`_...и ещё ${summary.failures.length - 120} строк(а)._`);
    lines.push('');
  }
  return lines.join('\n');
}

function main() {
  const args = process.argv.slice(2);
  const isolatedPath = args.find((a) => a.startsWith('--isolated='))?.slice(11);
  const livePath = args.find((a) => a.startsWith('--live='))?.slice(7);
  const outPath = args.find((a) => a.startsWith('--out='))?.slice(6);
  const fixtures = loadFixtures();

  const sections = ['# Итоги бенчмарка Альтаир (2026-12)', ''];
  if (isolatedPath) {
    const iso = summarizeRows(readJsonl(isolatedPath), fixtures);
    sections.push(renderMarkdown('Прогон 1 — Изолированная Ollama', iso));
  }
  if (livePath) {
    const live = summarizeRows(readJsonl(livePath), fixtures);
    sections.push(renderMarkdown('Прогон 2 — Живая Альтаир (со всеми инструментами)', live));
  }
  const md = sections.join('\n');
  if (outPath) {
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, md, 'utf8');
    console.log('Wrote summary to', outPath);
  } else {
    console.log(md);
  }
}

if (require.main === module) main();
module.exports = { checkRow, summarizeRows, renderMarkdown };
