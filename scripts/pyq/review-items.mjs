#!/usr/bin/env node
/**
 * Builds the manual-review queue for the processed papers (offline; exclusive-create outputs).
 *
 *   node scripts/pyq/review-items.mjs [--base academic-data/MAD1/QUIZ_1] [--manifest pilot-manifest.json]
 *
 * Categories:
 *   five-option            questions with 5 options (confirm the count against the PDF)
 *   ocr-error              known OCR errors; each links to a PROPOSED correction in corrections/corrections.jsonl
 *   code-indent-uncertain  code lines whose indentation could not be recovered (stay flagged until reviewed)
 *   image-content          image-only stems / shared contexts / options (placeholders stay; no OCR substitution)
 * Writes review/manual-review-items.json and review/manual-review-items.md.
 */
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { readLog, correctionStates, verifyChain } from './lib/corrections.js';

const { values: a } = parseArgs({ options: { base: { type: 'string', default: 'academic-data/MAD1/QUIZ_1' }, manifest: { type: 'string', default: 'pilot-manifest.json' } } });
const manifest = JSON.parse(fs.readFileSync(path.join(a.base, a.manifest), 'utf8'));
const log = readLog(path.join(a.base, 'corrections', 'corrections.jsonl'));
const chain = verifyChain(log);
if (!chain.ok) throw new Error(`corrections log failed verification: ${chain.errors.join('; ')}`);

const FIG_ONLY = /^(\[\[FIGURE p\d{2}-i\d{2}\]\]\s*)+$/;
const items = [];
const add = (item) => items.push({ itemId: `R${String(items.length + 1).padStart(3, '0')}`, status: 'open', ...item });

for (const { id } of manifest.papers) {
  const paper = JSON.parse(fs.readFileSync(path.join(a.base, 'json', `${id}.json`), 'utf8'));
  const trace = JSON.parse(fs.readFileSync(path.join(a.base, 'reports', `${id}.trace.json`), 'utf8'));
  const figFile = new Map();
  const leaves = [];
  for (const q of paper.questions) {
    for (const f of q.metadata?.source?.figures ?? []) figFile.set(f.ref, f.file);
    for (const x of q.subQuestions ?? [q]) { leaves.push({ q: x, parent: q.subQuestions ? q.number : null }); for (const f of x.metadata.source.figures) figFile.set(f.ref, f.file); }
  }
  const figsIn = (text) => [...text.matchAll(/\[\[FIGURE (p\d{2}-i\d{2})\]\]/g)].map((m) => ({ ref: m[1], file: figFile.get(m[1]) ?? null }));

  // five-option questions
  for (const { q } of leaves.filter(({ q: x }) => x.options?.length === 5)) {
    add({
      paperId: id, category: 'five-option', question: q.number, field: 'options',
      currentValue: q.options.map((o) => `${o.key}: ${o.text.length > 60 ? `${o.text.slice(0, 57)}…` : o.text}`),
      thirdPartyKeys: q.metadata.thirdPartyAnswer?.keys ?? null,
      sourceRef: { pages: q.metadata.source.pages, figures: figsIn(q.options.map((o) => o.text).join(' ')) },
      action: 'Confirm the PDF shows exactly 5 options (A–E) for this question. If not, record a correction on field "options".',
    });
  }

  // known OCR errors (proposed corrections)
  for (const c of correctionStates(log, id).filter((x) => /^model\b/i.test(x.proposedBy))) {
    add({
      paperId: id, category: 'ocr-error', question: c.target.question, field: c.target.field,
      currentValue: c.originalValue, proposedValue: c.correctedValue, proposedCorrection: c.correctionId, correctionStatus: c.status,
      sourceRef: { pages: [c.sourceRef.page], figures: c.sourceRef.figure ? [{ ref: c.sourceRef.figure, file: figFile.get(c.sourceRef.figure) ?? null }] : [] },
      action: `Compare with the PDF page; then run: corrections.mjs review --id ${c.correctionId} --status approved|rejected --reviewer "<name>"`,
    });
  }

  // uncertain code indentation
  for (const tq of trace.questions) {
    for (const f of tq.flags.filter((x) => x.code === 'CODE_INDENT_UNKNOWN')) {
      const n = f.message.match(/Code line (\d+)/)[1];
      const { q } = leaves.find(({ q: x }) => x.number === tq.number);
      const lines = q.stem.split('\n');
      const candidates = lines.map((l, i) => (new RegExp(`^${n}(\\s|$)`).test(l) ? i + 1 : null)).filter(Boolean);
      add({
        paperId: id, category: 'code-indent-uncertain', question: q.number,
        field: candidates.length === 1 ? `stem#L${candidates[0]}` : 'stem', codeLine: Number(n),
        currentValue: candidates.length === 1 ? lines[candidates[0] - 1] : candidates.map((i) => lines[i - 1]),
        ambiguous: candidates.length !== 1,
        sourceRef: { pages: q.metadata.source.pages, figures: [] },
        action: `Check code line ${n}'s indentation in the PDF. If wrong, record a correction on this stem line keeping the line number (4 spaces per indent level). The flag stays until reviewed.`,
      });
    }
  }

  // image-only content
  for (const top of paper.questions.filter((q) => q.subQuestions)) {
    const ctx = top.stem.replace(/\n*Based on the above data, answer the given subquestions\.\s*$/, '').trim();
    if (FIG_ONLY.test(ctx)) {
      add({
        paperId: id, category: 'image-content', question: top.number, field: 'stem', imageOnlyStem: true, imageOnlyOptions: [],
        sourceRef: { pages: top.metadata.source.pages, figures: figsIn(top.stem) },
        repeatedCopies: (top.metadata.source.repeatedContextCopies ?? []).map((r) => r.ref),
        action: 'Shared context is an image only. Confirm the crop is complete and legible. The placeholder stays; any transcription is a separate, human-approved correction that keeps the placeholder.',
      });
    }
  }
  for (const { q, parent } of leaves) {
    const stemRest = q.stem.replace(/\[\[FIGURE p\d{2}-i\d{2}\]\]/g, '').replace(/Select all that apply\./, '').trim();
    const imageOnlyStem = stemRest === '';
    const imageOptions = (q.options ?? []).filter((o) => FIG_ONLY.test(o.text.trim())).map((o) => o.key);
    if (!imageOnlyStem && imageOptions.length === 0) continue;
    add({
      paperId: id, category: 'image-content', question: q.number, parent, field: imageOnlyStem && imageOptions.length ? 'stem+options' : imageOnlyStem ? 'stem' : 'options',
      imageOnlyStem, imageOnlyOptions: imageOptions,
      sourceRef: { pages: q.metadata.source.pages, figures: figsIn([imageOnlyStem ? q.stem : '', ...(q.options ?? []).filter((o) => imageOptions.includes(o.key)).map((o) => o.text)].join(' ')) },
      action: 'Confirm each crop is complete, legible and attached to the right stem/option. Placeholders stay; do not substitute OCR text.',
    });
  }
}

const counts = items.reduce((m, i) => ({ ...m, [i.category]: (m[i.category] ?? 0) + 1 }), {});
const out = { generatedAt: new Date().toISOString(), papers: manifest.papers.map((p) => p.id), correctionsLog: { entries: chain.count, headHash: chain.head }, counts, items };
const jsonPath = path.join(a.base, 'review', 'manual-review-items.json');
fs.writeFileSync(jsonPath, `${JSON.stringify(out, null, 2)}\n`, { flag: 'wx' });

const md = ['# Manual review queue (pilot papers)', '', `Generated ${out.generatedAt}. ${items.length} open items: ${Object.entries(counts).map(([k, v]) => `${k} ${v}`).join(', ')}.`, '',
  'Rules: placeholders and crops stay (no OCR substitution); code line numbers stay; corrections are recorded only through `scripts/pyq/corrections.mjs` (append-only) and applied as a new JSON version.', ''];
const short = (v) => { const s = typeof v === 'string' ? v : JSON.stringify(v); return s.length > 110 ? `${s.slice(0, 107)}…` : s; };
for (const cat of ['ocr-error', 'five-option', 'code-indent-uncertain', 'image-content']) {
  const list = items.filter((i) => i.category === cat);
  if (!list.length) continue;
  md.push(`## ${cat} (${list.length})`, '');
  for (const i of list) {
    const figs = i.sourceRef.figures.map((f) => (f.file ? `[${f.ref}](../${f.file})` : f.ref)).join(', ');
    md.push(`- [ ] **${i.itemId}** \`${i.paperId}\` Q${i.question ?? 'paper'} \`${i.field}\` (pages ${i.sourceRef.pages.join(', ')})${figs ? ` · figures: ${figs}` : ''}`);
    if (cat === 'ocr-error') md.push(`  - current: \`${short(i.currentValue)}\``, `  - proposed (${i.proposedCorrection}, ${i.correctionStatus}): \`${short(i.proposedValue)}\``);
    if (cat === 'five-option') md.push(`  - options: ${i.currentValue.map((o) => `\`${short(o)}\``).join('; ')}`, `  - third-party key: ${i.thirdPartyKeys?.join(', ') ?? 'n/a'}`);
    if (cat === 'code-indent-uncertain') md.push(`  - code line ${i.codeLine}: \`${short(i.currentValue)}\`${i.ambiguous ? ' (ambiguous: line number occurs more than once)' : ''}`);
    if (cat === 'image-content') md.push(`  - image-only stem: ${i.imageOnlyStem ? 'yes' : 'no'}; image-only options: ${i.imageOnlyOptions.length ? i.imageOnlyOptions.join(', ') : 'none'}${i.repeatedCopies?.length ? `; repeated copies: ${i.repeatedCopies.join(', ')}` : ''}`);
    md.push(`  - action: ${i.action}`);
  }
  md.push('');
}
fs.writeFileSync(path.join(a.base, 'review', 'manual-review-items.md'), md.join('\n'), { flag: 'wx' });
console.log(`ok: ${items.length} review items ${JSON.stringify(counts)} → ${jsonPath}`);
