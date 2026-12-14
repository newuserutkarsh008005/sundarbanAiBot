#!/usr/bin/env node
/**
 * Builds the human-review evidence package (read-only on PDFs, JSON and the corrections log; never applies anything).
 *   node scripts/pyq/evidence-package.mjs --tool <compiled evidence.swift binary> [--base academic-data/MAD1/QUIZ_1]
 * Output: <base>/evidence/ (must not exist yet).
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { readLog, verifyChain, correctionStates } from './lib/corrections.js';

const { values: a } = parseArgs({ options: { base: { type: 'string', default: 'academic-data/MAD1/QUIZ_1' }, tool: { type: 'string' } } });
if (!a.tool) throw new Error('--tool is required');
const B = a.base, OUT = path.join(B, 'evidence');
if (fs.existsSync(OUT)) throw new Error(`${OUT} exists; refusing to overwrite`);
for (const d of ['crops/corrections', 'crops/five-option', 'crops/indentation', 'july2026/side-by-side', 'july2026/backslash']) fs.mkdirSync(path.join(OUT, d), { recursive: true });
const tool = (...args) => execFileSync(a.tool, args.map(String), { encoding: 'utf8' });
const write = (rel, text) => fs.writeFileSync(path.join(OUT, rel), text, { flag: 'wx' });
const manifest = JSON.parse(fs.readFileSync(path.join(B, 'pilot-manifest.json'), 'utf8'));
const pdfOf = (id) => path.join(B, 'pdfs', manifest.papers.find((p) => p.id === id).file);
const extracted = new Map(); const X = (id) => extracted.get(id) ?? extracted.set(id, JSON.parse(fs.readFileSync(path.join(B, 'extracted', `${id}.extracted.json`), 'utf8'))).get(id);
const r1 = (v) => Math.round(v * 10) / 10;
const SCALE = 2.2;

/** Per-page vertical spans of a question card, from its header to the next header (or end marker). */
function questionSpans(id, number) {
  const x = X(id);
  const heads = [];
  for (const p of x.pages) for (const l of p.lines) {
    if (l.inImage) continue;
    const m = l.text.trim().match(/^Question\s*(\d+)$/);
    if (m && l.x < 60) heads.push({ n: m[1], page: p.page, y: l.y });
    if (/^(Sit this paper as a timed mock test|See the solution)/i.test(l.text.trim())) heads.push({ n: null, page: p.page, y: l.y, end: true });
  }
  heads.sort((u, v) => u.page - v.page || u.y - v.y);
  const i = heads.findIndex((h) => h.n === String(number));
  if (i < 0) throw new Error(`Q${number} header not found in ${id}`);
  const start = heads[i];
  const stop = heads.slice(i + 1).find((h) => h.n !== null || h.end) ?? { page: x.pages.length, y: 797 };
  const spans = [];
  for (let pg = start.page; pg <= stop.page; pg++) {
    const top = pg === start.page ? start.y - 10 : 36;
    const bottom = pg === stop.page ? stop.y - 4 : 797;
    if (bottom - top > 15) spans.push({ page: pg, top, bottom });
  }
  return spans;
}
function cropQuestion(id, number, dir, prefix, highlight = null) {
  const files = [];
  for (const s of questionSpans(id, number)) {
    const file = `${prefix}-p${String(s.page).padStart(2, '0')}.png`;
    const hl = highlight && highlight.page === s.page ? [highlight.x, highlight.y, highlight.w, highlight.h] : [];
    tool('crop', pdfOf(id), s.page, 38, s.top, 520, s.bottom - s.top, SCALE, path.join(OUT, dir, file), ...hl);
    files.push(`${dir}/${file}`);
  }
  return files;
}
/** Locates the OCR line (or text-layer line) best matching `text` on `page`, for highlighting. */
function locate(id, page, text) {
  const p = X(id).pages[page - 1];
  const want = String(text).split('\n')[0].replace(/\s+/g, ' ').trim().slice(0, 18);
  const pool = [...p.lines.filter((l) => !l.inImage), ...p.textLayer];
  const hit = pool.find((l) => l.text.replace(/\s+/g, ' ').includes(want)) ?? pool.find((l) => l.text.includes(want.slice(0, 10)));
  return hit ? { page, x: Math.max(40, hit.x - 4), y: hit.y - 3, w: Math.min(510, hit.w + 30), h: hit.h + 6 } : null;
}

// ── 1–3. corrections ───────────────────────────────────────────────────────────────────────────
const log = readLog(path.join(B, 'corrections', 'corrections.jsonl'));
const chain = verifyChain(log);
const corrections = log.filter((e) => e.kind === 'correction');
const correctionsOut = corrections.map((c) => {
  const state = correctionStates(log, c.paperId).find((s) => s.correctionId === c.correctionId);
  const hl = locate(c.paperId, c.sourceRef.page, c.originalValue);
  const crops = cropQuestion(c.paperId, c.target.question, 'crops/corrections', `${c.correctionId}-Q${c.target.question}`, hl);
  return { ...c, currentStatus: state.status, evidenceCrops: crops, highlighted: !!hl };
});
write('corrections-C0001-C0006.json', JSON.stringify({ exportedAt: new Date().toISOString(), note: 'Export only. Nothing approved or applied.', chain: { ok: chain.ok, entries: chain.count, headHash: chain.head }, corrections: correctionsOut }, null, 2) + '\n');

// ── 4–5. review queue ──────────────────────────────────────────────────────────────────────────
const queue = JSON.parse(fs.readFileSync(path.join(B, 'review', 'manual-review-items.json'), 'utf8'));
const traces = new Map(manifest.papers.map((p) => [p.id, JSON.parse(fs.readFileSync(path.join(B, 'reports', `${p.id}.trace.json`), 'utf8'))]));
for (const it of queue.items) {
  if (it.category === 'five-option') it.evidenceCrops = cropQuestion(it.paperId, it.question, 'crops/five-option', `${it.itemId}-${it.paperId.slice(12, 22)}-Q${it.question}`);
  if (it.category === 'code-indent-uncertain') {
    const f = traces.get(it.paperId).flags.find((x) => x.code === 'CODE_INDENT_UNKNOWN' && x.message.includes(`code line ${it.codeLine} at p`) && it.sourceRef.pages.includes(Number(x.message.match(/at p(\d+)/)[1])));
    const page = Number(f.message.match(/at p(\d+)/)[1]); const y = Number(f.message.match(/y=([\d.]+)/)[1]);
    const file = `${it.itemId}-${it.paperId.slice(12, 22)}-Q${it.question}-line${it.codeLine}-p${String(page).padStart(2, '0')}.png`;
    tool('crop', pdfOf(it.paperId), page, 38, Math.max(36, y - 110), 520, 230, SCALE, path.join(OUT, 'crops/indentation', file), 55, y - 3, 490, 15);
    it.evidenceCrops = [`crops/indentation/${file}`];
    it.sourceRef.lineLocation = { page, y };
  }
}
const byPaper = {};
for (const it of queue.items) ((byPaper[it.paperId] ??= {})[it.question ?? 'paper'] ??= []).push(it);
write('review-queue-by-paper.json', JSON.stringify({ exportedAt: new Date().toISOString(), counts: queue.counts, total: queue.items.length, byPaper }, null, 2) + '\n');

// ── 6. July 2026 comparison ───────────────────────────────────────────────────────────────────
const J = { canonical: 'MAD-1-Quiz-1-19-Jul-2026-Set-1-Quiz-Space.pdf', duplicate: 'MAD-1-Quiz-1-19-Jul-2026-Set-1-2-Quiz-Space (1).pdf' };
const fileInfo = (f) => { const buf = fs.readFileSync(path.join(B, 'pdfs', f)); return { file: f, bytes: buf.length, sha256: crypto.createHash('sha256').update(buf).digest('hex') }; };
const july = { files: { set1: fileInfo(J.canonical), set12: fileInfo(J.duplicate) } };
july.visual = JSON.parse(tool('diff', path.join(B, 'pdfs', J.canonical), path.join(B, 'pdfs', J.duplicate), 1.5, path.join(OUT, 'july2026/side-by-side')));
july.backslash = JSON.parse(tool('find', path.join(B, 'pdfs', J.canonical), '5000.\\'));
july.backslashCrops = [];
for (const [i, h] of july.backslash.entries()) {
  for (const [label, f] of [['set1', J.canonical], ['set12', J.duplicate]]) {
    const file = `backslash-${i + 1}-p${h.page}-${label}.png`;
    tool('crop', path.join(B, 'pdfs', f), h.page, 38, Math.max(36, h.y - 70), 520, 120, 3, path.join(OUT, 'july2026/backslash', file), h.x - 3, h.y - 2, h.w + 6, h.h + 4);
    july.backslashCrops.push(`july2026/backslash/${file}`);
  }
}
write('july2026/comparison.json', JSON.stringify(july, null, 2) + '\n');
console.log(JSON.stringify({ corrections: correctionsOut.map((c) => [c.correctionId, c.evidenceCrops.length, c.highlighted]), julyPages: july.visual.pages.map((p) => [p.page, p.differingPixels, p.bboxPoints && Object.values(p.bboxPoints).map(r1)]), backslash: july.backslash }, null, 1));
