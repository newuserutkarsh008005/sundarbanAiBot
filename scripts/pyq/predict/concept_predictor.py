#!/usr/bin/env python3
"""EXPERIMENTAL concept-level predictor for MAD1 Quiz 1 (separate from the frozen week-level champion).

This file never replaces predictor.py. It imports predictor.py read-only (ewma, training_indices, paper_totals,
load_baseline, backtest, _paired, _r, _pct) and builds a papers x concepts marks matrix from PROPOSED mappings:

  tier 'keyword'    concept-map-draft/mapping.draft.jsonl (v2): MODEL keyword inference, weakest evidence
  tier 'figure-ocr' mapping-batch-*.proposed.jsonl rows whose evidence is machine OCR of figures (unverified)
  tier 'stem-read'  mapping-batch-*.proposed.jsonl rows read from extracted stem/option text
  tier 'reviewed'   none yet (no mapping has been approved)

Rules
  * A batch row overrides the v2 row for the same question. A batch row with mapped=false leaves the question
    unmapped (deliberately: unclear questions stay unmapped).
  * v2 rows whose week mapping is a MANUAL user proposal (not approved) are EXCLUDED: proposed labels are never
    applied automatically. This covers the 11 holdout-2026 rows and 4 earlier rows.
  * Holdout (2026) papers never train a live forecast here, and never train a 2026 backtest fold
    (predictor.training_indices).
  * Marks of unmapped / excluded questions are reported in an 'unmapped' bucket, never redistributed.
  * No paper is assumed to be worth 50. A target total is optional.

  python3 -I scripts/pyq/predict/concept_predictor.py predict  [--target-total 50] [--min-tier keyword]
  python3 -I scripts/pyq/predict/concept_predictor.py evaluate --out academic-data/MAD1/QUIZ_1/analysis-concept-v1
"""
import argparse, glob, json, os, sys

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import predictor as P  # noqa: E402  (read-only reuse)

ROOT = os.path.abspath(os.path.join(HERE, '..', '..', '..'))
QUIZ = os.path.join(ROOT, 'academic-data', 'MAD1', 'QUIZ_1')
DRAFT = os.path.join(QUIZ, 'concept-map-draft')
DEFAULTS = dict(baseline=os.path.join(QUIZ, 'baseline', 'v1'), v2=os.path.join(DRAFT, 'mapping.draft.jsonl'),
                batches=os.path.join(DRAFT, 'mapping-batch-*.proposed.jsonl'),
                taxonomy=os.path.join(DRAFT, 'taxonomy.v3.draft.json'))
TIERS = ('keyword', 'figure-ocr', 'stem-read', 'reviewed')
TIER_RANK = {t: i for i, t in enumerate(TIERS)}
STATUS = 'EXPERIMENTAL - PROPOSED mappings, not reviewed; does not replace the week-level champion'


class ConceptError(P.PredictorError):
    pass


def _jsonl(path):
    with open(path) as fh:
        return [json.loads(line) for line in fh if line.strip()]


def load_inputs(baseline_dir=None, v2_path=None, batch_glob=None, taxonomy_path=None):
    baseline = P.load_baseline(baseline_dir or DEFAULTS['baseline'])
    v2 = _jsonl(v2_path or DEFAULTS['v2'])
    batches = []
    for path in sorted(glob.glob(batch_glob or DEFAULTS['batches'])):
        batches += _jsonl(path)
    with open(taxonomy_path or DEFAULTS['taxonomy']) as fh:
        taxonomy = json.load(fh)
    return baseline, v2, batches, taxonomy


def _batch_tier(row):
    if row.get('reviewStatus') == 'APPROVED':
        return 'reviewed'
    return 'figure-ocr' if row.get('evidenceType', '').startswith('figure') else 'stem-read'


def question_entries(v2, batches, taxonomy):
    """{(paperId, question): {'tier', 'entries': [(conceptId, week, weight)], 'source', 'excluded'}}.

    Raises ConceptError on an unknown concept id or weights that do not sum to 1.
    """
    known = {c['id'] for c in taxonomy['concepts']}
    alias = taxonomy.get('idAliases', {})

    def canon(cid):
        cid = alias.get(cid, cid)
        if cid not in known:
            raise ConceptError('UNKNOWN_CONCEPT', f'concept id not in taxonomy: {cid}', 5)
        return cid

    out = {}
    for r in v2:
        key = (r['paperId'], str(r['question']))
        if str(r.get('weekMappingSource', '')).startswith('MANUAL'):
            out[key] = dict(tier=None, entries=[], source='v2', excluded='unapproved MANUAL proposal')
            continue
        ents = []
        for m in r.get('mappings') or []:
            cs = m.get('concepts') or []
            for c in cs:
                ents.append((canon(c['id']), int(m['week']), float(m['weight']) / len(cs)))
        if ents and abs(sum(w for _, _, w in ents) - 1) > 1e-6:
            # a week entry with no concepts leaves weight unassigned: renormalise only what is mapped, and say so
            s = sum(w for _, _, w in ents)
            ents = [(c, wk, w / s) for c, wk, w in ents]
        out[key] = dict(tier='keyword' if ents else None, entries=ents, source='v2', excluded=None)
    for r in batches:
        key = (r['paperId'], str(r['question']))
        if not r.get('mapped'):
            out[key] = dict(tier=None, entries=[], source='batch', excluded=None, unmappedReason=r.get('unmappedReason'))
            continue
        ents = [(canon(e['conceptId']), int(e['week']), float(e['weight'])) for e in r['entries']]
        if abs(sum(w for _, _, w in ents) - 1) > 1e-6:
            raise ConceptError('BAD_WEIGHTS', f'weights for {key} do not sum to 1', 5)
        out[key] = dict(tier=_batch_tier(r), entries=ents, source='batch', excluded=None)
    return out


def concept_matrix(baseline, v2, batches, taxonomy, min_tier='keyword'):
    """Papers oldest-first (same order as predictor.marks_matrix), concept ids, and matrices:

    C  papers x concepts   proposed concept marks (question marks x weight)
    W  papers x weeks      the same marks aggregated by the week of each mapping entry
    U  papers              marks not mapped (unmapped, excluded, or below min_tier)
    tierMarks              {tier: papers-vector} marks by evidence tier
    """
    if min_tier not in TIER_RANK:
        raise ConceptError('INVALID_ARGUMENT', f'min_tier must be one of {", ".join(TIERS)}', 5)
    papers, _, _ = P.marks_matrix(baseline)
    row = {p['paperId']: i for i, p in enumerate(papers)}
    qe = question_entries(v2, batches, taxonomy)
    concepts = [c['id'] for c in taxonomy['concepts']]
    col = {c: j for j, c in enumerate(concepts)}
    weeks = list(range(1, 13))
    C, W, U = np.zeros((len(papers), len(concepts))), np.zeros((len(papers), 12)), np.zeros(len(papers))
    tier_marks = {t: np.zeros(len(papers)) for t in TIERS}
    counts = dict(questions=0, mapped=0, unmapped=0, excludedManual=0, belowMinTier=0)
    for q in baseline['questions']:
        if q['paperId'] not in row:
            continue
        i, mk = row[q['paperId']], float(q['marks'])
        counts['questions'] += 1
        e = qe.get((q['paperId'], str(q['number'])))
        if e is None or not e['entries']:
            U[i] += mk
            counts['unmapped'] += 1
            if e and e.get('excluded'):
                counts['excludedManual'] += 1
            continue
        if TIER_RANK[e['tier']] < TIER_RANK[min_tier]:
            U[i] += mk
            counts['belowMinTier'] += 1
            continue
        counts['mapped'] += 1
        tier_marks[e['tier']][i] += mk
        for cid, wk, w in e['entries']:
            C[i, col[cid]] += mk * w
            W[i, wk - 1] += mk * w
    return dict(papers=papers, concepts=concepts, weeks=weeks, C=C, W=W, U=U, tierMarks=tier_marks, counts=counts,
                questionEntries=qe)


def week_to_topic(baseline):
    """Baseline topic slug for weeks 1..5 (by slug prefix); later weeks have no baseline topic."""
    m = {}
    for t in baseline['topics']:
        if t['slug'][:1] == 'w' and t['slug'][1:3].isdigit():
            m[int(t['slug'][1:3])] = t['slug']
    return m


def topic_view(baseline, W):
    """Aggregate a papers x 12-week matrix onto baseline topics; weeks without a topic go to the last column 'other'."""
    wt = week_to_topic(baseline)
    topics = [t['slug'] for t in baseline['topics']]
    out = np.zeros((W.shape[0], len(topics) + 1))
    for k in range(12):
        slug = wt.get(k + 1)
        out[:, topics.index(slug) if slug else len(topics)] += W[:, k]
    return topics + ['other-weeks'], out


# ── prediction ─────────────────────────────────────────────────────────────────────────────────
def _forecast(X, T, idx, half_life=P.HALF_LIFE):
    hist, pres = X[idx], (X[idx] > 0).astype(float)
    return dict(p=P.ewma(pres, half_life), marks=P.ewma(hist, half_life), share=P.ewma(hist / T[idx][:, None], half_life))


def _sims(X, T, idx, p, seed, nsim, half_life=P.HALF_LIFE):
    rng = np.random.default_rng(seed)
    wts = 0.5 ** (np.arange(len(idx))[::-1] / half_life)
    hist, shist = X[idx], X[idx] / T[idx][:, None]
    sims, sims_s = np.zeros((nsim, X.shape[1])), np.zeros((nsim, X.shape[1]))
    for j in range(X.shape[1]):
        present = np.nonzero(hist[:, j] > 0)[0]
        if len(present):
            k = rng.choice(present, size=nsim, p=wts[present] / wts[present].sum())
            on = rng.random(nsim) < p[j]
            sims[:, j], sims_s[:, j] = hist[k, j] * on, shist[k, j] * on
    return sims, sims_s


def predict(baseline, v2, batches, taxonomy, target_total=None, min_tier='keyword', seed=7, simulations=20000,
            include_holdout_in_training=False):
    if target_total is not None and not (0 < float(target_total) <= 200):
        raise ConceptError('INVALID_ARGUMENT', 'target_total must be > 0 and <= 200', 5)
    if not (1000 <= int(simulations) <= 100000):
        raise ConceptError('INVALID_ARGUMENT', 'simulations must be between 1000 and 100000', 5)
    cm = concept_matrix(baseline, v2, batches, taxonomy, min_tier)
    papers, C, W, U = cm['papers'], cm['C'], cm['W'], cm['U']
    T = P.paper_totals(papers)
    idx = [i for i, p in enumerate(papers) if include_holdout_in_training or not p['holdout']]
    if len(idx) < 2:
        raise ConceptError('INVALID_ARGUMENT', 'need at least 2 training papers', 5)
    tt = None if target_total is None else float(target_total)
    fc, fw = _forecast(C, T, idx), _forecast(W, T, idx)
    sims, sims_s = _sims(C, T, idx, fc['p'], seed, int(simulations))
    pct, pct_s = P._pct(sims), P._pct(sims_s)
    tax = {c['id']: c for c in taxonomy['concepts']}
    tiers_by_concept = {}
    for (pid, _), e in cm['questionEntries'].items():
        if e['tier'] is None or TIER_RANK[e['tier']] < TIER_RANK[min_tier]:
            continue
        for cid, _, _ in e['entries']:
            tiers_by_concept.setdefault(cid, set()).add(e['tier'])
    train_support = (C[idx] > 0).sum(0)
    preds = []
    for j in sorted(range(len(cm['concepts'])), key=lambda j: (-fc['marks'][j], cm['concepts'][j])):
        if train_support[j] == 0:
            continue
        cid, c = cm['concepts'][j], tax[cm['concepts'][j]]
        tiers = sorted(tiers_by_concept.get(cid, ()), key=TIER_RANK.get)
        pr = dict(conceptId=cid, label=c['label'], termType=c.get('termType'), homeWeek=c.get('homeWeek'),
                  pAppear=P._r(fc['p'][j]), expectedMarks=P._r(fc['marks'][j]),
                  expectedShareOfPaper=P._r(fc['share'][j]),
                  range=dict(p10=P._r(pct[0, j]), p50=P._r(pct[1, j]), p90=P._r(pct[2, j]), approximate=True),
                  shareRange=dict(p10=P._r(pct_s[0, j]), p50=P._r(pct_s[1, j]), p90=P._r(pct_s[2, j]),
                                  approximate=True),
                  trainingPapersWithConcept=int(train_support[j]), evidenceTiers=tiers,
                  weakEvidence=bool(tiers == ['keyword'] or train_support[j] < 2),
                  reviewStatus='PROPOSED')
        if tt is not None:
            pr['expectedMarksAtTarget'] = P._r(fc['share'][j] * tt)
        preds.append(pr)
    wt = week_to_topic(baseline)
    weeks = []
    for k in range(12):
        if (W[idx, k] > 0).sum() == 0:
            continue
        w = dict(week=k + 1, baselineTopic=wt.get(k + 1), pAppear=P._r(fw['p'][k]), expectedMarks=P._r(fw['marks'][k]),
                 expectedShareOfPaper=P._r(fw['share'][k]))
        if tt is not None:
            w['expectedMarksAtTarget'] = P._r(fw['share'][k] * tt)
        weeks.append(w)
    ushare = P.ewma(U[idx][:, None] / T[idx][:, None])[0]
    trained = [papers[i]['paperId'] for i in idx]
    return dict(
        status=STATUS, subjectCode=baseline['subjectCode'], assessmentCode=baseline['assessmentCode'],
        baselineSha256=baseline['_sha256'],
        method=dict(model='recency EWMA over concept marks', halfLifePapers=P.HALF_LIFE, minTier=min_tier,
                    ranges='monte-carlo (approximate)', seed=seed, simulations=int(simulations),
                    trainingPapers=trained, holdoutExcludedFromTraining=not include_holdout_in_training),
        target=dict(totalMarks=tt, totalSource='request' if tt is not None else 'unspecified',
                    totalNote=None if tt is not None else 'No target total assumed; use expectedShareOfPaper.'),
        coverage=dict(cm['counts'], unmappedShareOfPaperEwma=P._r(ushare),
                      marksByTier={t: P._r(v[idx].sum()) for t, v in cm['tierMarks'].items()},
                      unmappedMarks=P._r(U[idx].sum())),
        concepts=preds, weeks=weeks,
        unmapped=dict(expectedShareOfPaper=P._r(ushare),
                      note='Marks of unmapped/excluded questions; not redistributed to concepts.'),
        caveats=[
            'EXPERIMENTAL. The week-level champion (predictor.py, recency_ewma) remains the supported forecast.',
            'Concept mappings are PROPOSED: most are keyword inference (weak); none is reviewed or approved.',
            'Figure-based mappings rely on unverified machine OCR of figures.',
            f'{len(idx)} training papers; most concepts appear in few papers, so per-concept estimates are very noisy.',
            'Unapproved MANUAL label proposals are excluded; holdout (2026) papers are not used for training.',
        ])


# ── evaluation ─────────────────────────────────────────────────────────────────────────────────
def _metrics(p, mk, y_m, T_ti):
    p = np.clip(p, 1e-3, 1 - 1e-3)
    y_app = (y_m > 0).astype(float)
    return dict(brier=float(np.mean((p - y_app) ** 2)), maeMarks=float(np.abs(mk - y_m).mean()),
                maeShare=float(np.abs(mk / T_ti - y_m / T_ti).mean()))


def week_level_backtest(baseline, cm, min_train=3):
    """Identical folds for: champion (recency EWMA on baseline topicModel labels), concept-recency aggregated to
    topics, concept-frequency aggregated to topics. Scored against BOTH label sets (they disagree), because the
    concept model predicts a different labelling than the one the champion is scored on."""
    papers, M_topics, M = P.marks_matrix(baseline)
    T = P.paper_totals(papers)
    topics_c, CT = topic_view(baseline, cm['W'])
    CT5 = CT[:, :len(M_topics)]  # 'other-weeks' column has no counterpart in the champion's label set
    folds = [(ti, P.training_indices(papers, ti)) for ti in range(len(papers))]
    folds = [(ti, idx) for ti, idx in folds if len(idx) >= min_train]
    models = {
        'champion_recency_ewma_topicModel': lambda idx: (P.ewma((M[idx] > 0).astype(float)), P.ewma(M[idx])),
        'concept_recency_ewma_agg': lambda idx: (P.ewma((CT5[idx] > 0).astype(float)), P.ewma(CT5[idx])),
        'concept_frequency_agg': lambda idx: (((CT5[idx] > 0).mean(0)), CT5[idx].mean(0)),
    }
    out = {}
    for target_name, Y in (('baselineTopicLabels', M), ('conceptDerivedWeekLabels', CT5)):
        per = []
        for ti, idx in folds:
            rec = dict(paperId=papers[ti]['paperId'], totalMarks=float(T[ti]), holdout=papers[ti]['holdout'],
                       trainPaperIds=[papers[i]['paperId'] for i in idx], methods={})
            for name, f in models.items():
                p, mk = f(idx)
                rec['methods'][name] = _metrics(p, mk, Y[ti], T[ti])
            per.append(rec)
        summ = {}
        for name in models:
            s = {k: P._r(np.mean([r['methods'][name][k] for r in per])) for k in ('brier', 'maeMarks', 'maeShare')}
            if name != 'champion_recency_ewma_topicModel':
                s['vsChampion'] = {k: P._paired([r['methods'][name][k] - r['methods']['champion_recency_ewma_topicModel'][k]
                                                 for r in per]) for k in ('brier', 'maeMarks', 'maeShare')}
            for grp, sel in (('total50', lambda r: r['totalMarks'] == 50), ('totalNot50', lambda r: r['totalMarks'] != 50),
                             ('holdoutUnseen2026', lambda r: r['holdout'])):
                rs = [r for r in per if sel(r)]
                s[grp] = ({k: P._r(np.mean([r['methods'][name][k] for r in rs])) for k in ('brier', 'maeShare')}
                          | {'folds': len(rs)}) if rs else None
            summ[name] = s
        out[target_name] = dict(methods=summ, perPaper=[
            dict(paperId=r['paperId'], totalMarks=r['totalMarks'], holdout=r['holdout'],
                 maeShare={k: P._r(v['maeShare']) for k, v in r['methods'].items()},
                 brier={k: P._r(v['brier']) for k, v in r['methods'].items()}) for r in per])
    agree = [float(np.abs(M[i] - CT5[i]).sum() / max(M[i].sum() + CT5[i].sum(), 1e-9)) for i in range(len(papers))]
    out['folds'] = [dict(testPaperId=papers[ti]['paperId'], trainPaperIds=[papers[i]['paperId'] for i in idx])
                    for ti, idx in folds]
    out['labelDisagreementPerPaper'] = [dict(paperId=papers[i]['paperId'], normalisedL1=P._r(a)) for i, a in enumerate(agree)]
    out['otherWeeksMarks'] = P._r(CT[:, -1].sum())
    return out


def calibration(C, papers, min_train=3, half_life=P.HALF_LIFE, bins=(0, .1, .3, .5, .7, 1.0001)):
    T = P.paper_totals(papers)
    ps, ys = [], []
    for ti in range(len(papers)):
        idx = P.training_indices(papers, ti)
        if len(idx) < min_train:
            continue
        support = (C[idx] > 0).any(0)  # concepts never seen before cannot be forecast; scored separately
        f = _forecast(C, T, idx, half_life)
        ps += list(f['p'][support]); ys += list((C[ti][support] > 0).astype(float))
    ps, ys = np.array(ps), np.array(ys)
    out = []
    for lo, hi in zip(bins[:-1], bins[1:]):
        m = (ps >= lo) & (ps < hi)
        out.append(dict(bin=[lo, min(hi, 1.0)], n=int(m.sum()),
                        meanPredicted=P._r(ps[m].mean()) if m.any() else None,
                        observedRate=P._r(ys[m].mean()) if m.any() else None))
    return out


def unseen_concepts(C, papers, concepts, min_train=3):
    """Concept appearances in a test paper that had zero training support (no model can forecast these)."""
    res = []
    for ti in range(len(papers)):
        idx = P.training_indices(papers, ti)
        if len(idx) < min_train:
            continue
        new = [concepts[j] for j in range(len(concepts)) if C[ti, j] > 0 and not (C[idx, j] > 0).any()]
        res.append(dict(paperId=papers[ti]['paperId'], newConcepts=len(new),
                        newConceptMarks=P._r(sum(C[ti, concepts.index(c)] for c in new))))
    return res


def evaluate(baseline, v2, batches, taxonomy, min_tier='keyword'):
    cm = concept_matrix(baseline, v2, batches, taxonomy, min_tier)
    papers, C, concepts = cm['papers'], cm['C'], cm['concepts']
    used = [j for j in range(len(concepts)) if C[:, j].any()]
    Cu, cu = C[:, used], [concepts[j] for j in used]
    concept_bt = P.backtest(Cu, papers, cu)
    # keep per-concept rows compact: only the concept baseline and recency model
    concept_bt['perTopic'] = {k: v for k, v in concept_bt['perTopic'].items() if k in ('frequency', P.BENCHMARK)}
    return dict(
        status=STATUS, minTier=min_tier, baselineSha256=baseline['_sha256'],
        coverage=dict(cm['counts'], conceptsUsed=len(used), conceptsInTaxonomy=len(concepts),
                      marksByTier={t: P._r(v.sum()) for t, v in cm['tierMarks'].items()},
                      unmappedMarks=P._r(cm['U'].sum()),
                      totalDeclaredMarks=P._r(P.paper_totals(papers).sum())),
        weekLevel=week_level_backtest(baseline, cm),
        conceptLevel=concept_bt,
        calibrationConceptRecency=calibration(Cu, papers),
        unseenConceptsPerFold=unseen_concepts(Cu, papers, cu),
        notes=[
            'conceptLevel uses predictor.backtest on the concept matrix: identical folds; frequency = concept '
            'baseline, recency_ewma = concept recency model.',
            'Actuals for every fold are PROPOSED labels (mostly keyword inference); accuracy is measured against '
            'unreviewed labels, not ground truth.',
            '2026 test folds are trained only on pre-2026 papers (predictor.training_indices); unapproved MANUAL '
            'proposals are excluded from both training and actuals.',
        ])


def _report_md(ev, ev_strict):
    wl = ev['weekLevel']
    lines = ['# Concept-level predictor v1 - evaluation (EXPERIMENTAL)', '',
             f"Status: {ev['status']}.", '',
             '## Coverage', '',
             f"Questions {ev['coverage']['questions']}, mapped {ev['coverage']['mapped']}, unmapped "
             f"{ev['coverage']['unmapped']} (of which {ev['coverage']['excludedManual']} excluded as unapproved MANUAL "
             f"proposals). Concepts used {ev['coverage']['conceptsUsed']}/{ev['coverage']['conceptsInTaxonomy']}.",
             f"Marks by evidence tier: {ev['coverage']['marksByTier']}; unmapped marks {ev['coverage']['unmappedMarks']} "
             f"of {ev['coverage']['totalDeclaredMarks']} declared.", '',
             '## Week level (identical folds)', '']
    for tgt in ('baselineTopicLabels', 'conceptDerivedWeekLabels'):
        lines += [f'Scored against **{tgt}**:', '', '| method | Brier | MAE marks | MAE share | share MAE (50) | '
                  'share MAE (not 50) | share MAE (2026 unseen) | vs champion share (better/worse, p) |',
                  '|---|---|---|---|---|---|---|---|']
        for name, s in wl[tgt]['methods'].items():
            vs = s.get('vsChampion', {}).get('maeShare')
            vs_txt = f"{vs['better']}/{vs['worse']}, p={vs['wilcoxonP']}" if vs else '-'
            g = lambda k: (s[k] or {}).get('maeShare')  # noqa: E731
            lines.append(f"| {name} | {s['brier']} | {s['maeMarks']} | {s['maeShare']} | {g('total50')} | "
                         f"{g('totalNot50')} | {g('holdoutUnseen2026')} | {vs_txt} |")
        lines.append('')
    cl = ev['conceptLevel']['methods']
    lines += ['## Concept level (identical folds, concepts with any mapped marks)', '',
              '| method | Brier | MAE marks | MAE share | pooled AUC | beats concept-recency? |', '|---|---|---|---|---|---|']
    for name, s in cl.items():
        lines.append(f"| {name} | {s['brier']} | {s['maeMarks']} | {s['maeShare']} | {s['pooledAUC']} | "
                     f"{s.get('genuinelyBeatsBenchmark', '(benchmark)')} |")
    lines += ['', '## Calibration of concept-recency pAppear (pooled over folds, previously-seen concepts)', '',
              '| bin | n | mean predicted | observed |', '|---|---|---|---|']
    for b in ev['calibrationConceptRecency']:
        lines.append(f"| {b['bin'][0]}-{b['bin'][1]} | {b['n']} | {b['meanPredicted']} | {b['observedRate']} |")
    lines += ['', '## Concepts never seen in training (unforecastable)', '', '| test paper | new concepts | marks |',
              '|---|---|---|']
    for u in ev['unseenConceptsPerFold']:
        lines.append(f"| {u['paperId']} | {u['newConcepts']} | {u['newConceptMarks']} |")
    lines += ['', f"## Strict tier (min tier = {ev_strict['minTier']}: batch stem/figure proposals only)", '',
              f"Mapped questions {ev_strict['coverage']['mapped']}; marks by tier {ev_strict['coverage']['marksByTier']}; "
              f"unmapped marks {ev_strict['coverage']['unmappedMarks']}. Too sparse for a meaningful forecast; "
              'reported for coverage only.', '']
    return '\n'.join(lines) + '\n'


def main(argv=None):
    ap = P._ArgParser(description='experimental concept-level predictor')
    ap.add_argument('cmd', choices=['predict', 'evaluate'])
    ap.add_argument('--baseline'); ap.add_argument('--v2'); ap.add_argument('--batches'); ap.add_argument('--taxonomy')
    ap.add_argument('--min-tier', default='keyword', choices=TIERS)
    ap.add_argument('--target-total', type=float)
    ap.add_argument('--seed', type=int, default=7)
    ap.add_argument('--simulations', type=int, default=20000)
    ap.add_argument('--out')
    ap.add_argument('--force', action='store_true')
    a = ap.parse_args(argv)
    try:
        inputs = load_inputs(a.baseline, a.v2, a.batches, a.taxonomy)
        if a.cmd == 'predict':
            res = predict(*inputs, target_total=a.target_total, min_tier=a.min_tier, seed=a.seed,
                          simulations=a.simulations)
            sys.stdout.write(json.dumps(res, allow_nan=False) + '\n')
            return 0
        ev = evaluate(*inputs, min_tier=a.min_tier)
        ev_strict = evaluate(*inputs, min_tier='figure-ocr')
        if a.out:
            if os.path.exists(os.path.join(a.out, 'evaluation.json')) and not a.force:
                raise ConceptError('EXISTS', 'output exists; pass --force to overwrite', 5)
            os.makedirs(a.out, exist_ok=True)
            with open(os.path.join(a.out, 'evaluation.json'), 'w') as fh:
                json.dump(dict(main=ev, strictTier=ev_strict), fh, indent=1, allow_nan=False, default=float)
            with open(os.path.join(a.out, 'report.md'), 'w') as fh:
                fh.write(_report_md(ev, ev_strict))
        else:
            sys.stdout.write(json.dumps(dict(main=ev, strictTier=ev_strict), allow_nan=False, default=float) + '\n')
        return 0
    except P.PredictorError as e:
        sys.stderr.write(json.dumps({'error': {'code': e.code, 'message': str(e)}}) + '\n')
        return e.exit_code


if __name__ == '__main__':
    sys.exit(main())
