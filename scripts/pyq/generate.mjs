#!/usr/bin/env node
/**
 * Stage B: build an ingestion-contract v1 JSON file from a Stage A extraction file.
 * Deterministic rules only. It never calls the database.
 *
 *   node scripts/pyq/generate.mjs --extracted <x.extracted.json> --manifest <manifest.json> --id <paperId> \
 *        --catalog <draft catalog> --out <id.json> --trace <id.trace.json>
 *
 * Policy, from the user's Milestone 4 decisions:
 *  - Image content becomes a placeholder [[FIGURE pNN-iMM]]. The cropped figure and its unverified OCR are referenced in
 *    question metadata (metadata.source.figures) and in the review artifacts, never in the stem.
 *  - Third-party answer keys go ONLY in metadata.thirdPartyAnswer (status "unofficial-unverified", with the source recorded).
 *    The authoritative `answer` field is never set.
 *  - Topic mappings proposed here are tagged source "MODEL" against the UNAPPROVED draft catalog.
 *  - Nothing is silently omitted: every dropped line and every anomaly is written to the trace.
 * Output files are created exclusively (never overwritten).
 */
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

const GENERATOR_VERSION = 'm4-generate-1';
const { values: args } = parseArgs({
  options: {
    extracted: { type: 'string' }, manifest: { type: 'string' }, id: { type: 'string' }, catalog: { type: 'string' },
    out: { type: 'string' }, trace: { type: 'string' }, 'figures-base': { type: 'string', default: 'extracted' },
  },
});
for (const k of ['extracted', 'manifest', 'id', 'catalog', 'out', 'trace']) if (!args[k]) throw new Error(`--${k} is required`);

const X = JSON.parse(fs.readFileSync(args.extracted, 'utf8'));
const manifest = JSON.parse(fs.readFileSync(args.manifest, 'utf8'));
const spec = { ...manifest.defaults, ...manifest.papers.find((p) => p.id === args.id) };
if (!spec.examDate) throw new Error(`paper ${args.id} not in manifest`);
if (spec.sha256 !== X.source.sha256) throw new Error(`sha256 mismatch for ${args.id}: manifest ${spec.sha256} vs extracted ${X.source.sha256}`);
const catalog = JSON.parse(fs.readFileSync(args.catalog, 'utf8'));
const trace = { generator: GENERATOR_VERSION, paperId: spec.id, dropped: [], flags: [], questions: [] };
const flag = (scope, code, message, extra = {}) => trace.flags.push({ scope, code, message, ...extra });

// ── 1. Element stream (reading order across pages) ─────────────────────────────────────────────
const PAGE_STRIDE = 2000;
const NOISE = [
  [/quiz ?spac|spacee|izspac|acee\.?c/i, 'site watermark'],
  [/^q?u[iyý]?[zy]+y?[.,]?$/i, 'site watermark fragment'],
  [/^qu[yý]z/i, 'site watermark fragment'],
  [/^(le|ee|e)?\.co[mr]?\.?$/i, 'site watermark fragment'],
  [/^COI$|^C0I$/, 'site watermark fragment'],
  [/^[•·]$|^[•·] ?c$|^\(0\)$/, 'UI glyph'],
];
const END_MARKERS = [/^Sit this paper as a timed mock test/i, /^See the solution/i];
const BADGE = /^[•·]?\s*Correct$/;

// Cyrillic look-alikes that OCR emits inside English text (logged; the papers contain no Cyrillic).
const HOMOGLYPHS = { 'А': 'A', 'В': 'B', 'С': 'C', 'Е': 'E', 'Н': 'H', 'К': 'K', 'М': 'M', 'О': 'O', 'Р': 'P', 'Т': 'T', 'Х': 'X',
  'а': 'a', 'е': 'e', 'о': 'o', 'р': 'p', 'с': 'c', 'у': 'y', 'х': 'x', 'З': '3', 'в': 'B' };
let homoglyphCount = 0;
function normalizeHomoglyphs(text) {
  return text.replace(/[АВСЕНКМОРТХаеорсухЗв]/g, (c) => { homoglyphCount += 1; return HOMOGLYPHS[c]; });
}
const elements = [];
let ended = false;
let codeBlockLines = 0;
const FAINT_INK = 200; // 5th-percentile luminance: real text <= ~165, the diagonal site watermark >= ~229
const NUMBERED = /^\s*(\d{1,3})\s+(\S.*)$/;
for (const page of X.pages) {
  const imagesById = new Map(page.images.map((im) => [im.id, im]));
  const items = [];
  const ocrLines = page.lines.filter((l) => !l.inImage); // figure text is read from the figure's own OCR instead
  for (const line of ocrLines) {
    if (line.ink >= FAINT_INK) { trace.dropped.push({ page: page.page, y: line.y, text: line.text, reason: `faint watermark text (ink ${line.ink})` }); continue; }
    // Watermark over a dark figure is not faint; catch short no-space tokens overlapping a figure's edge.
    const overlapsFigure = page.images.some((im) => line.x < im.x + im.w && line.x + line.w > im.x && line.y < im.y + im.h + 3 && line.y + line.h > im.y - 3);
    if (overlapsFigure && /^\S{1,6}$/.test(line.text.trim()) && !/^\d+$/.test(line.text.trim())) {
      trace.dropped.push({ page: page.page, y: line.y, text: line.text, reason: 'short token overlapping a figure edge (watermark over figure)' });
      continue;
    }
    items.push({ kind: 'text', page: page.page, ...line, text: normalizeHomoglyphs(line.text) });
  }
  // Code-line recovery from the PDF text layer (vector code blocks only). Vision sometimes drops a whole code line
  // and keeps just its line-number gutter digit. R1: bare gutter number with nothing else on its row → take the
  // text-layer line at the same height that starts with that number. R2: a numbered text-layer line with no OCR on
  // its row whose number continues a neighbouring OCR row.
  // R3: numbered vector code blocks (>= 2 consecutive numbered text-layer lines). Characters come from the text
  // layer (exact for these monospace runs); indentation, which the text layer collapses, comes from OCR x positions.
  const seenTL = new Set();
  const numbered = page.textLayer
    .filter((t) => { const k = `${Math.round(t.y)}|${Math.round(t.x)}|${t.text}`; if (seenTL.has(k)) return false; seenTL.add(k); return true; })
    .map((t) => ({ t, m: t.text.match(/^\s*(\d{1,3})(?:\s+(.*))?$/) }))
    .filter(({ t, m }) => m && t.x < 120 && t.h < 14 && t.y >= 36 && t.y <= page.height - 45)
    .sort((a, b) => a.t.y - b.t.y);
  const blocks = [];
  for (const n of numbered) {
    const last = blocks[blocks.length - 1]?.at(-1);
    if (last && Number(n.m[1]) === Number(last.m[1]) + 1 && n.t.y - last.t.y < 24) blocks.at(-1).push(n); else blocks.push([n]);
  }
  const uniqueTL = page.textLayer.filter((t, i, all) => all.findIndex((u) => u.text === t.text && Math.abs(u.x - t.x) < 1 && Math.abs(u.y - t.y) < 1) === i);
  for (const block of blocks.filter((b) => b.length >= 2)) {
    // The text layer can split one code line into several pieces on the same row: append those right of the numbered piece.
    for (const b of block) {
      const extra = uniqueTL
        .filter((u) => u !== b.t && Math.abs(u.y - b.t.y) < 2 && u.x >= b.t.x + b.t.w - 1 && !/^\s*\d{1,3}(\s|$)/.test(u.text))
        .sort((u, v) => u.x - v.x);
      if (extra.length) {
        let text = b.t.text;
        let right = b.t.x + b.t.w;
        for (const u of extra) { text += (u.x - right > 2 ? ' ' : '') + u.text; right = u.x + u.w; }
        b.m = text.match(/^\s*(\d{1,3})(?:\s+(.*))?$/);
      }
    }
    const top = block[0].t.y - 3, bottom = block.at(-1).t.y + block.at(-1).t.h + 3;
    const inBlock = (o) => o.kind === 'text' && o.y + o.h / 2 >= top && o.y + o.h / 2 <= bottom && o.x >= 55;
    const ocrRows = items.filter(inBlock);
    const rowPieces = (t) => ocrRows.filter((o) => Math.abs(o.y + o.h / 2 - (t.y + t.h / 2)) < 5 && !/^\s*\d{1,3}\s*$/.test(o.text));
    // Text-layer rows with no content but OCR content on the same row: the text layer split the line; keep OCR's text.
    for (const b of block) {
      if (b.m[2]) continue;
      const pieces = rowPieces(b.t).sort((x, y) => x.x - y.x);
      if (!pieces.length) continue;
      b.m = [b.m[0], b.m[1], pieces.map((o) => o.text.replace(/^\s*\d{1,3}\s+/, '').trim()).join(' ')];
      b.fromOcr = true;
    }
    const ocrCharW = median(ocrRows.filter((o) => o.text.trim().length >= 8).map((o) => o.w / o.text.trim().length));
    const charW = Number.isFinite(ocrCharW) && ocrCharW > 2 ? ocrCharW : median(block.filter((b) => b.m[2]).map((b) => b.t.w / b.t.text.trim().length));
    const contentX = block.map(({ t, m }) => {
      if (!m[2]) return null; // empty code line: no indentation to recover
      const pieces = rowPieces(t);
      if (!pieces.length) return null;
      const first = pieces.reduce((a, b) => (a.x < b.x ? a : b));
      const lead = first.x < 75 ? first.text.match(/^\s*\d{1,3}\s+/) : null; // gutter number merged into the piece (only possible at the gutter)
      return lead ? first.x + lead[0].length * charW : first.x;
    });
    // Indentation levels: cluster content x positions (gaps > 7pt start a new level). The source's indent steps are
    // not uniform in points, so emit 4 spaces per visual level (documented normalization).
    const known = [...new Set(contentX.filter((x) => x !== null).map((x) => Math.round(x * 10) / 10))].sort((a, b) => a - b);
    const levelStarts = known.filter((x, i) => i === 0 || x - known[i - 1] > 7);
    const levelOf = (x) => levelStarts.filter((start) => x >= start - 0.01).length - 1;
    for (let k = items.length - 1; k >= 0; k--) if (inBlock(items[k])) items.splice(k, 1);
    block.forEach(({ t, m }, j) => {
      const content = (m[2] ?? '').trim();
      let indent = 0;
      const notes = [];
      if (content && contentX[j] === null) {
        flag(`p${page.page}`, 'CODE_INDENT_UNKNOWN', `No OCR anchor for code line ${m[1]} at p${page.page} y=${t.y}; indentation not recovered`);
        notes.push({ code: 'CODE_INDENT_UNKNOWN', message: `Code line ${m[1]}: indentation not recovered (no OCR anchor); check against the page` });
      }
      else if (content) indent = 4 * Math.max(0, levelOf(contentX[j]));
      const fromOcr = block[j].fromOcr === true;
      items.push({ kind: 'text', page: page.page, text: `${m[1]} ${' '.repeat(indent)}${content}`.trimEnd(), x: t.x, y: t.y, w: t.w, h: t.h, conf: 1, ink: 0, greenLeft: 0, greenText: 0, source: fromOcr ? 'ocr+textLayerNumber' : 'textLayer', recovered: 'R3', notes });
    });
    codeBlockLines += block.length;
  }
  const rowHasContent = (l) => items.some((o) => o !== l && o.kind === 'text' && Math.abs(o.y - l.y) < 4 && o.x > l.x + 5);
  for (const l of [...items]) {
    const m = l.text.match(/^\s*(\d{1,3})\s*$/);
    if (!m || l.x > 120 || rowHasContent(l)) continue;
    const t = page.textLayer.find((tl) => Math.abs(tl.y - l.y) < 4 && tl.text.match(NUMBERED)?.[1] === m[1]);
    if (!t) continue;
    Object.assign(l, { text: t.text.trim(), source: 'textLayer', conf: 1, recovered: 'R1', notes: [{ code: 'CODE_LINE_FROM_TEXT_LAYER', message: `Code line ${m[1]} missing from OCR; taken from the PDF text layer` }] });
    flag(`p${page.page}`, 'CODE_LINE_FROM_TEXT_LAYER', `OCR kept only gutter number ${m[1]} at p${page.page} y=${l.y}; line text taken from the PDF text layer: "${t.text.trim().slice(0, 80)}"`);
  }
  for (const t of page.textLayer) {
    const m = t.text.match(NUMBERED);
    if (!m || t.x > 120 || t.h > 20 || t.y < 36 || t.y > page.height - 45) continue;
    if (items.some((o) => o.kind === 'text' && Math.abs(o.y - t.y) < 4)) continue;
    const n = Number(m[1]);
    const neighbour = items.find((o) => o.kind === 'text' && o.x < 130 && Math.abs(o.y - t.y) < 25 &&
      [n - 1, n + 1].includes(Number((o.text.match(/^\s*(\d{1,3})(\s|$)/) ?? [])[1])));
    if (!neighbour) continue;
    if (page.images.some((im) => t.y + t.h / 2 >= im.y && t.y + t.h / 2 <= im.y + im.h && t.x >= im.x - 2 && t.x <= im.x + im.w)) continue;
    items.push({ kind: 'text', page: page.page, text: t.text.trim(), x: t.x, y: t.y, w: t.w, h: t.h, conf: 1, ink: 0, greenLeft: 0, greenText: 0, source: 'textLayer', recovered: 'R2', notes: [{ code: 'CODE_LINE_FROM_TEXT_LAYER', message: `Code line ${n} missing from OCR; taken from the PDF text layer` }] });
    flag(`p${page.page}`, 'CODE_LINE_FROM_TEXT_LAYER', `Line missing from OCR at p${page.page} y=${t.y}; taken from the PDF text layer: "${t.text.trim().slice(0, 80)}"`);
  }
  for (const im of imagesById.values()) items.push({ kind: 'figure', page: page.page, ...im });
  for (const c of page.controls) items.push({ kind: 'control', page: page.page, ...c, h: 0 });
  items.sort((a, b) => a.y - b.y || a.x - b.x);
  for (const it of items) {
    it.g = (it.page - 1) * PAGE_STRIDE + it.y;
    it.cg = it.g + (it.h ?? 0) / 2; // vertical centre (controls: y is already the centre)
    if (ended) {
      if (it.kind !== 'control') trace.dropped.push({ page: it.page, y: it.y, text: it.text ?? `[figure ${it.id}]`, reason: 'after end-of-paper marker' });
      continue;
    }
    if (it.kind === 'text') {
      if (END_MARKERS.some((re) => re.test(it.text))) { ended = true; trace.dropped.push({ page: it.page, y: it.y, text: it.text, reason: 'end-of-paper marker' }); continue; }
      if (it.y < 36) { trace.dropped.push({ page: it.page, y: it.y, text: it.text, reason: 'header band' }); continue; }
      const noise = NOISE.find(([re]) => re.test(it.text.trim()));
      if (noise) { trace.dropped.push({ page: it.page, y: it.y, text: it.text, reason: noise[1] }); continue; }
      if (BADGE.test(it.text.trim()) && it.x > 440) it.kind = 'badge';
    }
    elements.push(it);
  }
}

// ── 2. Paper header ────────────────────────────────────────────────────────────────────────────
const isQuestionHead = (e) => e.kind === 'text' && e.x < 60 && /^Question\s*\d+$/.test(e.text.trim());
const firstHead = elements.findIndex(isQuestionHead);
const headerLines = elements.slice(0, firstHead).filter((e) => e.kind === 'text').map((e) => e.text.trim());
const countsLine = headerLines.find((t) => /questions?,\s*[\d.]+\s*marks?/i.test(t)) ?? null;
const declared = countsLine
  ? (() => { const m = countsLine.match(/(\d+)\s*questions?,\s*([\d.]+)\s*marks?,\s*(\d+)\s*minutes?/i); return m ? { questions: +m[1], marks: +m[2], minutes: +m[3] } : null; })()
  : null;
if (!declared) flag('paper', 'HEADER_COUNTS_NOT_FOUND', 'Could not read "N questions, M marks, T minutes" from the paper header');

// ── 3. Question segmentation ──────────────────────────────────────────────────────────────────
const TYPE_LABELS = [
  [/^One correct option$/i, 'MCQ'],
  [/^One or more correct options$/i, 'MSQ'],
  [/^Numerical answer$/i, 'NAT'],
];
const heads = elements.map((e, i) => (isQuestionHead(e) ? i : -1)).filter((i) => i >= 0);
// A header's "+N marks <type>" label sits on the same row, right of it; it may sort just before the header.
const labelOf = new Map();
for (const hi of heads) {
  const head = elements[hi];
  labelOf.set(hi, elements.filter((e) => e.kind === 'text' && e !== head && e.page === head.page && Math.abs(e.y - head.y) < 8 && e.x > 250));
}
const claimed = new Set([...labelOf.values()].flat());
const rawQuestions = heads.map((hi, k) => {
  const head = elements[hi];
  const number = head.text.trim().match(/\d+/)[0];
  const end = k + 1 < heads.length ? heads[k + 1] : elements.length;
  const body = [];
  let marks = null; let type = null; const labelTexts = [];
  for (const e of labelOf.get(hi)) {
    {
      let rest = e.text.trim();
      const m = rest.match(/^\+\s*([\d.]+)\s*marks?\s*/i);
      if (m) { marks = Number(m[1]); rest = rest.slice(m[0].length).trim(); }
      if (rest) {
        const t = TYPE_LABELS.find(([re]) => re.test(rest));
        if (t) type = t[1]; else labelTexts.push(rest);
      }
    }
  }
  for (const e of elements.slice(hi + 1, end)) if (!claimed.has(e)) body.push(e);
  return { number, head, body, marks, type, labelTexts };
});

// ── helpers ───────────────────────────────────────────────────────────────────────────────────
const figRef = (f) => `[[FIGURE ${f.id}]]`;
/** Merge text pieces into visual rows (same baseline), keeping figures as their own rows. */
function rows(items) {
  const out = [];
  for (const e of [...items].sort((a, b) => a.g - b.g || a.x - b.x)) {
    const last = out[out.length - 1];
    if (e.kind === 'text' && last && last.kind === 'text' && Math.abs(last.g - e.g) < 5) {
      last.parts.push(e); last.parts.sort((a, b) => a.x - b.x);
      last.text = last.parts.map((p) => p.text.trim()).join(' ');
      continue;
    }
    out.push(e.kind === 'text' ? { kind: 'text', g: e.g, x: e.x, parts: [e], text: e.text.trim() } : e);
  }
  return out;
}
const SUSPECT = (t) => /^[A-Z]{3,6}$/.test(t) && !/^(HTML|CSS|HTTP|SQL|URL|API|GET|POST|PUT|JSON|XML|MVC|TRUE|FALSE|NULL|NONE|DNS|TCP|UDP)$/.test(t);
const render = (items) => rows(items).map((r) => (r.kind === 'figure' ? figRef(r) : r.text)).join('\n').trim();
const minConf = (items) => Math.min(1, ...items.filter((e) => e.kind === 'text').map((e) => e.conf));
const pagesOf = (items) => [...new Set(items.map((e) => e.page))].sort((a, b) => a - b);
const figureMeta = (f, role) => {
  const agree = f.ocr.filter((o) => o.agree).length;
  return {
    ref: f.id, role, page: f.page,
    file: `${args['figures-base']}/${f.file}`,
    ocrText: ocrLayout(f.ocr),
    ocrStatus: 'machine-unverified',
    ocrAgreement: `${agree}/${f.ocr.length} lines identical at 2x and 3x`,
  };
};
/** Rebuild figure OCR as lines, approximating indentation from x offsets (code screenshots). */
function ocrLayout(ocr) {
  if (ocr.length === 0) return '';
  const sorted = [...ocr].sort((a, b) => a.y - b.y || a.x - b.x);
  const charW = median(sorted.map((o) => o.w / Math.max(o.text.length, 1)));
  const minX = Math.min(...sorted.map((o) => o.x));
  const lines = [];
  for (const o of sorted) {
    const last = lines[lines.length - 1];
    if (last && Math.abs(last.y - o.y) < o.h * 0.5) { last.text += ` ${o.text}`; continue; }
    lines.push({ y: o.y, text: ' '.repeat(Math.max(0, Math.round((o.x - minX) / charW))) + o.text });
  }
  return lines.map((l) => l.text).join('\n');
}
function median(a) { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : 1; }
// Option letter at the start of an OCR line, including look-alikes OCR produces (Cyrillic А В С Е, lowercase c/в).
const LETTER_PREFIX = /^(?:[^\sA-F]\s+)?[•·oOО0○◯◉●]?\s*([A-FАВСЕcсв])(?=\s|$)\s*/; // optional one-char OCR junk before the radio/letter
const LETTER_MAP = { 'А': 'A', 'В': 'B', 'в': 'B', 'С': 'C', 'с': 'C', 'c': 'C', 'Е': 'E' };

// ── 4. Per-question parsing ───────────────────────────────────────────────────────────────────
const BASED_ON = /^Based on the above data,? answer the given sub-?questions\.?$/i;
const parsed = rawQuestions.map((q) => {
  const qflags = [];
  const qf = (code, message) => { qflags.push({ code, message }); flag(`Q${q.number}`, code, message); };
  if (q.marks === null) qf('MARKS_NOT_FOUND', 'No "+N marks" label found next to the question header');
  if (q.type === null) qf('TYPE_NOT_FOUND', `No known type label next to the header${q.labelTexts.length ? ` (saw: ${q.labelTexts.join(' | ')})` : ''}`);
  else if (q.labelTexts.length) qf('UNPARSED_HEADER_TEXT', `Unparsed text beside header: ${q.labelTexts.join(' | ')}`);

  let body = q.body;
  // shared comprehension context
  let context = null;
  const basedIdx = body.findIndex((e) => e.kind === 'text' && BASED_ON.test(e.text.trim()));
  if (basedIdx >= 0) {
    context = body.slice(0, basedIdx);
    body = body.slice(basedIdx + 1);
  }

  const out = { number: q.number, type: q.type ?? 'OTHER', marks: q.marks ?? 0, flags: qflags, context, head: q.head };
  for (const e of q.body) {
    for (const note of e.notes ?? []) { qflags.push(note); }
    if (e.kind === 'text' && SUSPECT(e.text.trim()) && e.x > 120) qf('SUSPECT_FRAGMENT', `Isolated token "${e.text.trim()}" (p${e.page} y=${e.y}) kept in text; likely watermark/OCR noise, check source`);
  }
  const badges = body.filter((e) => e.kind === 'badge');
  const figures = [];

  if (q.type === 'NAT') {
    const ai = body.findIndex((e) => e.kind === 'text' && /^Answer\s*:/i.test(e.text.trim()));
    const stemItems = body.slice(0, ai >= 0 ? ai : body.length).filter((e) => e.kind === 'text' || e.kind === 'figure');
    out.stem = render(stemItems);
    stemItems.filter((e) => e.kind === 'figure').forEach((f) => figures.push(figureMeta(f, 'stem')));
    if (ai >= 0) {
      const raw = body[ai].text.trim().replace(/^Answer\s*:\s*/i, '');
      const num = Number(raw.replace(/,/g, ''));
      out.thirdParty = Number.isFinite(num) && raw !== '' ? { value: num } : { raw };
      if (!Number.isFinite(num)) qf('NAT_ANSWER_UNPARSED', `Third-party answer "${raw}" is not a number`);
      const trailing = body.slice(ai + 1).filter((e) => e.kind === 'text' || e.kind === 'figure');
      if (trailing.length) qf('TRAILING_CONTENT', `Content after the answer line: ${render(trailing).slice(0, 120)}`);
    } else qf('NAT_ANSWER_NOT_FOUND', 'No "Answer: X" line found');
    out.items = body; out.figures = figures; out.minConf = minConf(stemItems);
    return out;
  }

  const controls = body.filter((e) => e.kind === 'control');
  if (controls.length === 0) {
    qf('NO_OPTIONS_FOUND', 'No option controls found');
    out.stem = render(body.filter((e) => e.kind !== 'control' && e.kind !== 'badge'));
    out.options = []; out.items = body; out.figures = figures; out.minConf = minConf(body);
    return out;
  }
  const BAND = 12;
  const stemItems = body.filter((e) => (e.kind === 'text' || e.kind === 'figure') && e.cg < controls[0].g - BAND);
  stemItems.filter((e) => e.kind === 'figure').forEach((f) => figures.push(figureMeta(f, 'stem')));
  out.stem = render(stemItems);

  const spacing = controls.length > 1 ? median(controls.slice(1).map((c, i) => c.g - controls[i].g)) : 120;
  const options = controls.map((c, i) => {
    const key = String.fromCharCode(65 + i);
    const lo = c.g - BAND;
    const hi = i + 1 < controls.length ? controls[i + 1].g - BAND : Infinity;
    let members = body.filter((e) => (e.kind === 'text' || e.kind === 'figure') && e.cg >= lo && e.cg < hi);
    if (hi === Infinity) {
      const limit = c.g + Math.max(spacing, 60) * 1.6;
      const trailing = members.filter((e) => e.cg > limit);
      if (trailing.length) {
        qf('TRAILING_CONTENT', `Content well below the last option (kept out of option ${key}): ${render(trailing).slice(0, 160)}`);
        members = members.filter((e) => e.cg <= limit);
      }
    }
    // strip a leading option letter (OCR often merges "A" with the option text)
    let letterSeen = null;
    const cleaned = [];
    for (const e of [...members].sort((a, b) => a.g - b.g || a.x - b.x)) {
      if (e.kind === 'text' && e.x < 85 && letterSeen === null) {
        const m = e.text.trim().match(LETTER_PREFIX);
        if (m) {
          letterSeen = LETTER_MAP[m[1]] ?? m[1];
          const rest = e.text.trim().slice(m[0].length);
          if (rest) cleaned.push({ ...e, text: rest });
          continue;
        }
      }
      cleaned.push(e);
    }
    if (cleaned.some((e) => e.kind === 'figure')) {
      for (let k = cleaned.length - 1; k >= 0; k--) {
        const e = cleaned[k];
        if (e.kind === 'text' && /^\S{1,3}$/.test(e.text.trim())) {
          trace.dropped.push({ page: e.page, y: e.y, text: e.text, reason: `stray token beside option ${key} figure (Q${q.number})` });
          cleaned.splice(k, 1);
        }
      }
    }
    if (letterSeen && letterSeen !== key) qf('OPTION_LETTER_MISMATCH', `Control #${i + 1} expected letter ${key} but OCR read "${letterSeen}"`);
    cleaned.filter((e) => e.kind === 'figure').forEach((f) => figures.push(figureMeta(f, `option ${key}`)));
    let text = render(cleaned);
    if (!text) { text = '[[OPTION TEXT NOT EXTRACTED]]'; qf('EMPTY_OPTION', `Option ${key} has no extracted text or figure`); }
    const badge = badges.some((b) => Math.abs(b.cg - c.g) < 16);
    const green = c.green >= 0.3;
    if (badge !== green) qf('ANSWER_EVIDENCE_CONFLICT', `Option ${key}: green control=${green}, "Correct" badge=${badge}`);
    return { key, text, correct: badge || green, evidence: { greenControl: green, correctBadge: badge, letterSeen }, minConf: minConf(cleaned) };
  });
  const keys = options.filter((o) => o.correct).map((o) => o.key);
  if (q.type === 'MCQ' && keys.length !== 1) qf('ANSWER_COUNT', `MCQ has ${keys.length} marked-correct options (${keys.join(',') || 'none'})`);
  if (q.type === 'MSQ' && keys.length < 1) qf('ANSWER_COUNT', 'MSQ has no marked-correct option');
  const unmatched = badges.filter((b) => !controls.some((c) => Math.abs(b.cg - c.g) < 16));
  if (unmatched.length) qf('UNMATCHED_BADGE', `${unmatched.length} "Correct" badge(s) not beside any option control`);
  out.options = options;
  out.thirdParty = keys.length ? { keys } : null;
  out.items = body; out.figures = figures;
  out.minConf = Math.min(minConf(stemItems), ...options.map((o) => o.minConf));
  if (!out.stem) qf('EMPTY_STEM', 'No stem text found before the options');
  const odd = [...new Set([out.stem, ...options.map((o) => o.text)].join('').match(/[^\x20-\x7E\n→←•’‘“”–—×÷≤≥°]/gu) ?? [])];
  if (odd.length) qf('UNEXPECTED_CHARACTERS', `Unexpected characters (likely OCR noise): ${odd.join(' ')}`);
  return out;
});

// ── 5. Topic proposals (keyword heuristic against the DRAFT catalog; source MODEL) ───────────────
const slugs = catalog.topics.map((t) => t.slug);
const slugFor = (prefix) => slugs.find((s) => s.startsWith(prefix));
const KEYWORDS = {
  [slugFor('w01')]: [/\bhttp\b/i, /status code/i, /\brequest\b/i, /\bresponse\b/i, /\burl\b/i, /\bprotocol/i, /\bserver\b/i, /\bclient\b/i, /latency|bandwidth|throughput/i, /\bdns\b|\btcp\b|\bip address/i, /\bport\b/i, /\bcurl\b/i, /\bheaders?\b/i],
  [slugFor('w02')]: [/\bhtml\b/i, /\bcss\b/i, /<!doctype/i, /<(div|p|h\d|span|body|head|style|table|ul|li|a)\b/i, /\bselector|specificity/i, /\bstyle\b/i, /\bclass=/i, /\bunicode|utf-?8|ascii|encoding\b/i, /hexadecimal|binary|base[- ]?\d+/i, /\bmarkup\b/i],
  [slugFor('w03')]: [/\bjinja/i, /\btemplate/i, /\bpyhtml\b/i, /\{\{.*\}\}|\{%/, /\bview\b/i, /\brender/i, /accessib/i, /\bmvc\b/i],
  [slugFor('w04')]: [/\bsql\b/i, /\bselect\b.*\bfrom\b/i, /\bjoin\b/i, /\bdatabase\b/i, /\btable\b/i, /\brelational\b/i, /\bprimary key|foreign key/i, /\bentity|er diagram|one-to-many|many-to-many/i, /\bsqlite|sqlalchemy|orm\b/i, /\bmodel\b/i],
  [slugFor('w05')]: [/\bcontroller/i, /\bflask\b/i, /@app\.route|\broute\b/i, /\bcrud\b/i, /business logic/i, /\bmvc\b/i, /request\.(form|args)/i],
};
function proposeTopics(q, contextText) {
  const text = [contextText, q.stem, ...(q.options ?? []).map((o) => o.text), ...q.figures.map((f) => f.ocrText)].join('\n');
  const scores = Object.entries(KEYWORDS).map(([slug, res]) => [slug, res.filter((re) => re.test(text)).length]).sort((a, b) => b[1] - a[1]);
  const [top, second] = scores;
  if (!top || top[1] === 0) return { topics: null, proposal: { method: 'keyword-heuristic-v1', confidence: 'none', scores: Object.fromEntries(scores) } };
  const confidence = top[1] >= 3 && top[1] >= 2 * second[1] ? 'high' : top[1] >= 2 && top[1] > second[1] ? 'medium' : 'low';
  return {
    topics: [{ slug: top[0], source: 'MODEL' }],
    proposal: { method: 'keyword-heuristic-v1', confidence, scores: Object.fromEntries(scores.filter(([, s]) => s > 0)), catalog: 'MAD1 DRAFT catalog (not approved)' },
  };
}

// ── 6. Assemble contract JSON ─────────────────────────────────────────────────────────────────
const answerSource = { name: 'Quiz Space', site: 'quizspacee.com', document: X.source.file };
function leaf(q, contextText = '') {
  const { topics, proposal } = proposeTopics(q, contextText);
  const meta = {
    source: { pages: pagesOf([q.head, ...q.items]), figures: q.figures },
    extraction: { method: 'ocr-layout-v1', minOcrConfidence: Math.round(q.minConf * 100) / 100, flags: q.flags.map((f) => f.code) },
    topicProposal: proposal,
  };
  if (q.thirdParty) {
    meta.thirdPartyAnswer = {
      ...q.thirdParty,
      status: 'unofficial-unverified',
      authoritative: false,
      source: answerSource,
      evidence: q.options ? Object.fromEntries(q.options.filter((o) => o.correct).map((o) => [o.key, o.evidence])) : { line: 'Answer: …' },
    };
  }
  const node = { number: q.number, type: q.type, stem: q.stem || '[[STEM NOT EXTRACTED]]', marks: q.marks };
  if (q.options && q.options.length) node.options = q.options.map((o) => ({ key: o.key, text: o.text }));
  if (topics) node.topics = topics;
  node.metadata = meta;
  trace.questions.push({ number: q.number, type: q.type, marks: q.marks, options: q.options?.length ?? 0, thirdParty: q.thirdParty, flags: q.flags, minConf: q.minConf, topic: topics?.[0]?.slug ?? null, confidence: proposal.confidence });
  return node;
}

const questionsOut = [];
for (let i = 0; i < parsed.length; i++) {
  const q = parsed[i];
  if (!q.context) { questionsOut.push(leaf(q)); continue; }
  // group consecutive questions that share the same comprehension context
  // The source repeats the context before each sub-question; repeated copies OCR slightly differently,
  // so compare word sets (Jaccard >= 0.8) instead of exact text.
  const words = (c) => new Set(c.map((e) => (e.kind === 'figure' ? e.ocr.map((o) => o.text).join(' ') : e.text)).join(' ').toLowerCase().match(/[a-z0-9_]+/g) ?? []);
  const similar = (a, b) => { const A = words(a), B = words(b); const inter = [...A].filter((w) => B.has(w)).length; return inter / Math.max(1, A.size + B.size - inter); };
  const group = [q];
  while (i + 1 < parsed.length && parsed[i + 1].context && similar(parsed[i + 1].context, q.context) >= 0.8) {
    const sim = similar(parsed[i + 1].context, q.context);
    if (sim < 1) flag(`Q${parsed[i + 1].number}`, 'CONTEXT_OCR_VARIANT', `Repeated shared context differs slightly from Q${q.number}'s copy (word overlap ${sim.toFixed(2)}); Q${q.number}'s copy is stored`);
    group.push(parsed[++i]);
  }
  const ctxItems = q.context.filter((e) => e.kind === 'text' || e.kind === 'figure');
  const contextText = ctxItems.map((e) => (e.kind === 'figure' ? ocrLayout(e.ocr) : e.text)).join('\n');
  const ctxFigures = ctxItems.filter((e) => e.kind === 'figure').map((f) => figureMeta(f, 'shared context'));
  if (group.length === 1) flag(`Q${q.number}`, 'SINGLE_ITEM_GROUP', 'Comprehension context used by only one question; kept as a group of one');
  const marks = Math.round(group.reduce((s, g) => s + g.marks, 0) * 100) / 100;
  questionsOut.push({
    number: `${group[0].number}-${group[group.length - 1].number}`,
    type: 'OTHER',
    stem: `${render(ctxItems) || '[[CONTEXT NOT EXTRACTED]]'}\n\nBased on the above data, answer the given subquestions.`,
    marks,
    metadata: {
      kind: 'comprehension-group',
      source: {
        pages: pagesOf(ctxItems.length ? ctxItems : [q.head]),
        figures: ctxFigures,
        repeatedOnEachSubQuestion: true,
        repeatedContextCopies: group.slice(1).flatMap((g) => g.context.filter((e) => e.kind === 'figure').map((f) => ({ ref: f.id, page: f.page, file: `${args['figures-base']}/${f.file}`, beforeQuestion: g.number }))),
      },
      note: 'The source repeats this shared context before every sub-question; it is stored once here.',
    },
    subQuestions: group.map((g) => leaf(g, contextText)),
  });
}

trace.homoglyphNormalizations = homoglyphCount;
trace.codeBlockLinesFromTextLayer = codeBlockLines;
const topLevel = questionsOut.reduce((s, q) => s + q.marks, 0);
const paper = {
  schemaVersion: 1,
  subjectCode: spec.subjectCode,
  assessmentCode: spec.assessmentCode,
  paper: {
    academicYear: spec.academicYear,
    term: spec.term,
    variant: spec.variant,
    examDate: spec.examDate,
    title: spec.title,
    totalMarks: declared?.marks ?? Math.round(topLevel * 100) / 100,
    ...(declared?.minutes ? { durationMinutes: declared.minutes } : {}),
    metadata: {
      source: {
        file: X.source.file,
        sha256: X.source.sha256,
        pages: X.source.pages,
        publisher: 'Quiz Space (quizspacee.com): third-party compilation titled "PYQ with answer key"; not an official IITM document',
        headerLines: headerLines,
        declared,
      },
      identity: { calendarYear: Number(spec.academicYear), term: spec.term, variant: spec.variant, rule: 'calendar year + IITM term (jan|may|sep) + variant' },
      answerKey: { status: 'unofficial-unverified', authoritative: false, source: answerSource, location: 'question metadata.thirdPartyAnswer only; `answer` fields deliberately left empty' },
      dataSplit: spec.dataSplit,
      examDateNote: spec.examDateNote ?? null,
      duplicates: spec.duplicates ?? [],
      topicMapping: { source: 'MODEL', catalog: 'academic-data/MAD1/catalog-draft/MAD1.catalog.draft.json (DRAFT, not approved)', final: false },
      figurePolicy: 'Image content is replaced by [[FIGURE pNN-iMM]] placeholders; crops and unverified OCR are referenced in question metadata.source.figures',
      pipeline: { extract: X.pipeline.version, generate: GENERATOR_VERSION, review: 'pending' },
    },
  },
  source: { filename: X.source.file },
  questions: questionsOut,
};

const json = JSON.stringify(paper, null, 2) + '\n';
// Same pattern as the extractor: real e-mail TLDs or the IITM domain (does not match code like `x@app.route`).
const piiHit = json.match(/[A-Za-z0-9•._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.(com|org|net|edu|gov|in|io|co|uk|us|me|ai|dev|info)\b/i) ?? json.match(/iitm\.ac\.in|downloaded by/i);
if (piiHit) {
  const masked = piiHit[0].replace(/^[^@]+/, (local) => `${'*'.repeat(local.length)}`);
  throw new Error(`PII guard tripped (email-like token "${masked}" at offset ${piiHit.index}); nothing written`);
}
fs.mkdirSync(path.dirname(args.out), { recursive: true });
fs.mkdirSync(path.dirname(args.trace), { recursive: true });
fs.writeFileSync(args.out, json, { flag: 'wx' });
fs.writeFileSync(args.trace, JSON.stringify(trace, null, 2) + '\n', { flag: 'wx' });
console.log(`ok ${spec.id}: questions=${parsed.length} top-level=${questionsOut.length} flags=${trace.flags.length} dropped=${trace.dropped.length}`);
