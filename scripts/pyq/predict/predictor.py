#!/usr/bin/env python3
"""
MAD1 Quiz 1 topic predictor over a frozen baseline (numpy + scikit-learn; read-only; never touches the database).

Library:   from predictor import load_baseline, predict
CLI:       python3 scripts/pyq/predict/predictor.py --baseline <dir> [--term jan|may|sep]
                  [--min-confidence low|medium|high] [--seed 7] [--simulations 20000] [--no-backtest]
                  [--target-total <marks>]
           Prints one JSON document on stdout. On failure prints {"error": {"code", "message"}} on stderr and exits
           3 (BASELINE_NOT_FOUND), 4 (BASELINE_INTEGRITY), 5 (INVALID_ARGUMENT) or 1 (anything else).

Benchmark / primary method: recency-weighted (EWMA, fixed half-life 2 papers) appearance rate and raw marks.
Paper totals vary (50, 45, 39), so every prediction also carries expectedShareOfPaper (marks / declared paper total)
and, when a target total is requested, expectedMarksAtTarget. No paper is assumed to be worth 50.
Comparisons (never claimed better unless the backtest's beatsRule says so): frequency, last paper, Logistic
Regression + Ridge, recency_ewma_share (share of paper total, half-life 2) and recency_ewma_share_nested (half-life
chosen inside each training window only). All methods are scored on one identical list of chronological folds.
Ranges: Monte Carlo, APPROXIMATE AND UNCERTAIN (only ~12 papers): appearance ~ Bernoulli(EWMA pAppear),
marks-if-present resampled from past papers with recency weights. Topic labels are MODEL-proposed against an
unapproved draft catalog.
"""
import argparse, hashlib, json, os, sys

import numpy as np

HALF_LIFE = 2.0  # fixed benchmark half-life; see HALF_LIFE_PROVENANCE
HALF_LIFE_GRID = (0.5, 1.0, 2.0, 3.0, 4.0, 6.0, float('inf'))  # inf = equal weights (plain mean)
TERMS = ['jan', 'may', 'sep']
NEXT_TERM = {'jan': 'may', 'may': 'sep', 'sep': 'jan'}
CONF_RANK = {'none': 0, 'low': 1, 'medium': 2, 'high': 3}
BENCHMARK = 'recency_ewma'
NESTED = 'recency_ewma_share_nested'
HALF_LIFE_PROVENANCE = (
    'Benchmark half-life = 2 papers: a default hard-coded in the original MVP (mvp.py). No half-life search was run '
    'and none is recorded, so it was not fitted to backtest results; it is kept fixed here and never re-tuned. Any '
    'half-life that is selected (recency_ewma_share_nested) is chosen inside each training window only.')
SELECTION_PROCEDURE = (
    'Nested: for each outer test paper, an inner rolling-origin backtest is run over that fold\'s training papers only '
    '(min 2 inner training papers, same holdout rule). The appearance half-life minimises inner Brier and the share '
    'half-life minimises inner share-of-total MAE over the grid; ties go to the value nearest 2. Outer test papers '
    'never take part in selection. The live prediction repeats the procedure over all papers.')
RANGES_NOTE = ('Prediction ranges (p10/p50/p90) are APPROXIMATE AND UNCERTAIN: a Monte Carlo resample of only {n} '
               'historical papers with MODEL topic labels; they understate uncertainty about labels, syllabus changes '
               'and paper format, and are not calibrated intervals.')
FIELD_NOTES = dict(
    expectedMarks='Benchmark EWMA of raw labelled marks per paper (historical scale; papers had different totals).',
    expectedShareOfPaper='EWMA (benchmark half-life) of labelled marks / that paper\'s declared total. Scale-free.',
    expectedMarksAtTarget='expectedShareOfPaper x the requested target total (present only when one is requested).',
    expectedShare='Share of the predicted labelled marks (sums to 1 across topics); used to allocate mock-test marks.',
)


class PredictorError(Exception):
    def __init__(self, code, message, exit_code=1):
        super().__init__(message)
        self.code, self.exit_code = code, exit_code


# ── baseline ───────────────────────────────────────────────────────────────────────────────────
def _sha256(path):
    with open(path, 'rb') as fh:
        return hashlib.sha256(fh.read()).hexdigest()


def load_baseline(directory):
    """Load baseline.json and verify it against MANIFEST.json. Raises PredictorError."""
    bpath, mpath = os.path.join(directory, 'baseline.json'), os.path.join(directory, 'MANIFEST.json')
    if not (os.path.isfile(bpath) and os.path.isfile(mpath)):
        raise PredictorError('BASELINE_NOT_FOUND', 'frozen baseline not found', 3)
    with open(mpath) as fh:
        manifest = json.load(fh)
    sha = _sha256(bpath)
    if manifest.get('files', {}).get('baseline.json') != sha:
        raise PredictorError('BASELINE_INTEGRITY', 'baseline.json does not match MANIFEST.json', 4)
    with open(bpath) as fh:
        baseline = json.load(fh)
    if baseline.get('schemaVersion') != 1:
        raise PredictorError('BASELINE_INTEGRITY', 'unsupported baseline schemaVersion', 4)
    baseline['_sha256'] = sha
    return baseline


def _sort_date(d):
    return d if len(d) == 10 else d + '-15'


def marks_matrix(baseline, min_confidence='low'):
    """(papers oldest-first, topic slugs, papers x topics matrix of labelled marks)."""
    papers = sorted(baseline['papers'], key=lambda p: p.get('sortDate') or _sort_date(p['examDate']))
    topics = [t['slug'] for t in baseline['topics']]
    col = {t: j for j, t in enumerate(topics)}
    row = {p['paperId']: i for i, p in enumerate(papers)}
    M = np.zeros((len(papers), len(topics)))
    for q in baseline['questions']:
        slug = q.get('topicModel')
        if slug is None or CONF_RANK.get(q.get('topicConfidence') or 'none', 0) < CONF_RANK[min_confidence]:
            continue
        if q['paperId'] in row and slug in col:
            M[row[q['paperId']], col[slug]] += float(q['marks'])
    return papers, topics, M


# ── estimators ─────────────────────────────────────────────────────────────────────────────────
def paper_totals(papers):
    """Declared total marks per paper (oldest first). Never assumed to be 50; a non-positive total is an integrity error."""
    T = np.array([float(p['totalMarks']) for p in papers])
    if (T <= 0).any():
        raise PredictorError('BASELINE_INTEGRITY', 'every paper needs a positive declared totalMarks', 4)
    return T


def ewma(x, half_life=HALF_LIFE):
    """Exponentially weighted mean over rows (oldest first); the newest row has weight 1. half_life=inf is the plain mean."""
    wts = 0.5 ** (np.arange(len(x))[::-1] / half_life)
    return (wts[:, None] * x).sum(0) / wts.sum()


def features(hist, term):
    n = len(hist)
    pres = (hist > 0).astype(float)
    last_idx = np.array([np.nonzero(pres[:, j])[0][-1] if pres[:, j].any() else -1 for j in range(hist.shape[1])])
    since = np.where(last_idx >= 0, n - 1 - last_idx, n)
    return np.column_stack([
        pres.mean(0), hist.mean(0) / 10, hist[-1] / 10, ewma(hist) / 10, ewma(pres), np.minimum(since, 5) / 5,
        *[np.full(hist.shape[1], float(term == tm)) for tm in TERMS],
    ])


def _train_set(M, papers, idx):
    Xs, ya, ym = [], [], []
    for k in range(1, len(idx)):
        Xs.append(features(M[idx[:k]], papers[idx[k]]['term'])); ya.append(M[idx[k]] > 0); ym.append(M[idx[k]])
    return np.vstack(Xs), np.concatenate(ya).astype(int), np.concatenate(ym)


def select_half_life(M, T, papers, idx, grid=HALF_LIFE_GRID, min_inner_train=2):
    """Choose EWMA half-lives using ONLY the papers in `idx` (an inner rolling-origin backtest inside them).

    Appearance half-life minimises inner Brier; share half-life minimises inner MAE of share-of-paper-total.
    Ties go to the value closest (log scale) to the fixed benchmark half-life. With no inner fold, the benchmark
    half-life is returned. The outer test paper is never in `idx`, so it cannot influence the choice.
    """
    S = M / T[:, None]
    sub = [papers[i] for i in idx]
    inner = []
    for k in range(len(idx)):
        tr = training_indices(sub, k)
        if len(tr) >= min_inner_train:
            inner.append((idx[k], [idx[t] for t in tr]))
    if not inner:
        return dict(halfLifeAppear=HALF_LIFE, halfLifeShare=HALF_LIFE, innerFolds=0)
    sa, ss = {}, {}
    for hl in grid:
        ba, bs = [], []
        for ti, tr in inner:
            p = np.clip(ewma((M[tr] > 0).astype(float), hl), 1e-3, 1 - 1e-3)
            ba.append(np.mean((p - (M[ti] > 0)) ** 2))
            bs.append(np.mean(np.abs(ewma(S[tr], hl) - S[ti])))
        sa[hl], ss[hl] = float(np.mean(ba)), float(np.mean(bs))
    near = lambda h: abs(np.log2(h / HALF_LIFE))  # noqa: E731 - inf for the plain mean, so it loses ties
    pick = lambda sc: min(grid, key=lambda h: (round(sc[h], 10), near(h)))  # noqa: E731
    return dict(halfLifeAppear=pick(sa), halfLifeShare=pick(ss), innerFolds=len(inner))


def estimate(M, papers, idx, term, target_total=None, nested=True):
    """All methods fitted on papers `idx` (chronological) for a paper of `term`.

    Returns {method: {'p': pAppear, 'marks': expected marks or None, 'share': expected share of paper total or None}}.
    Raw-marks methods predict marks (share = marks / target_total when a total is given); share methods predict
    marks / declared paper total (marks = share * target_total when a total is given).
    """
    from sklearn.linear_model import LogisticRegression, Ridge  # imported lazily: only this comparison needs it
    T = paper_totals(papers)
    hist, shist = M[idx], (M / T[:, None])[idx]
    pres = (hist > 0).astype(float)

    def raw(p, mk):
        return dict(p=p, marks=mk, share=None if target_total is None else mk / target_total)

    def shr(p, sh, **extra):
        return dict(p=p, share=sh, marks=None if target_total is None else sh * target_total, **extra)

    out = {
        'frequency': raw(pres.mean(0), hist.mean(0)),
        BENCHMARK: raw(ewma(pres), ewma(hist)),
        'last_paper': raw(pres[-1], hist[-1]),
        'recency_ewma_share': shr(ewma(pres), ewma(shist)),
    }
    if len(idx) >= 2:
        Xtr, yatr, ymtr = _train_set(M, papers, idx)
        Xte = features(hist, term)
        if len(set(yatr)) > 1:
            p_lr = LogisticRegression(C=1.0, max_iter=2000).fit(Xtr, yatr).predict_proba(Xte)[:, 1]
        else:
            p_lr = np.full(M.shape[1], float(yatr[0]))
        out['logistic_ridge'] = raw(p_lr, np.clip(Ridge(alpha=1.0).fit(Xtr, ymtr).predict(Xte), 0, None))
    if nested:
        sel = select_half_life(M, T, papers, idx)
        out[NESTED] = shr(ewma(pres, sel['halfLifeAppear']), ewma(shist, sel['halfLifeShare']), selection=sel)
    return out


# ── backtest ───────────────────────────────────────────────────────────────────────────────────
def training_indices(papers, ti):
    """Strictly earlier papers; a holdout (2026) test paper never sees another holdout paper in training."""
    test = papers[ti]
    return [i for i in range(ti) if papers[i]['sortDate'] < test['sortDate'] and not (test['holdout'] and papers[i]['holdout'])]


def _paired(diffs):
    """Per-paper differences (method - benchmark; negative = method better)."""
    from scipy.stats import wilcoxon
    d = np.asarray(diffs, dtype=float)
    p = None
    if np.any(np.abs(d) > 1e-12):
        try:
            p = float(wilcoxon(d, zero_method='wilcox', alternative='two-sided').pvalue)
        except ValueError:
            p = None
    return dict(meanDiff=_r(d.mean()), better=int((d < -1e-12).sum()), worse=int((d > 1e-12).sum()),
                ties=int((np.abs(d) <= 1e-12).sum()), wilcoxonP=_r(p))


BEATS_RULE = ('A method "genuinely beats" the benchmark only if, on the identical folds, its mean Brier AND mean '
              'share-MAE are both lower AND at least one of the two paired Wilcoxon tests has p < 0.05.')


def backtest(M, papers, topics=None, min_train=3):
    """Rolling-origin backtest. Every method is scored on the SAME folds (same test papers, same training papers).

    The test paper's declared total is treated as known at prediction time (it is printed on the paper): share methods
    use it to turn share into marks, raw methods use it to turn marks into share. maeShare is the scale-free metric.
    """
    from scipy.stats import spearmanr
    from sklearn.metrics import roc_auc_score
    T = paper_totals(papers)
    S = M / T[:, None]
    topics = topics or [str(j) for j in range(M.shape[1])]
    folds = [(ti, training_indices(papers, ti)) for ti in range(len(papers))]
    folds = [(ti, idx) for ti, idx in folds if len(idx) >= min_train]
    per, pooled, topic_err, expected = [], {}, {}, None
    for ti, idx in folds:
        y_app, y_m, y_s = (M[ti] > 0).astype(int), M[ti], S[ti]
        est = estimate(M, papers, idx, papers[ti]['term'], target_total=T[ti], nested=True)
        if expected is None:
            expected = set(est)
        if set(est) != expected:
            raise PredictorError('BACKTEST_FOLDS', 'methods were not evaluated on identical folds', 1)
        rec = {'ti': ti, 'trainedOn': idx, 'methods': {}, 'selection': est[NESTED]['selection']}
        for name, e in est.items():
            p, mk, sh = np.clip(e['p'], 1e-3, 1 - 1e-3), e['marks'], e['share']
            rho = spearmanr(mk, y_m).statistic if np.std(mk) > 0 and np.std(y_m) > 0 else float('nan')
            rec['methods'][name] = dict(
                brier=float(np.mean((p - y_app) ** 2)), maeMarks=float(np.abs(mk - y_m).mean()),
                maeShare=float(np.abs(sh - y_s).mean()), spearman=float(rho),
                top2Overlap=len(set(np.argsort(-mk)[:2]) & set(np.argsort(-y_m)[:2])) / 2)
            pl = pooled.setdefault(name, {'p': [], 'y': []})
            pl['p'] += list(p); pl['y'] += list(y_app)
            te = topic_err.setdefault(name, {'sq': [], 'am': [], 'as': []})
            te['sq'].append((p - y_app) ** 2); te['am'].append(np.abs(mk - y_m)); te['as'].append(np.abs(sh - y_s))
        per.append(rec)

    metrics = ('brier', 'maeMarks', 'maeShare', 'spearman', 'top2Overlap')
    methods = {}
    for name, pl in pooled.items():
        recs = [r['methods'][name] for r in per]
        s = {k: _r(np.nanmean([m[k] for m in recs])) for k in metrics}
        s['testPapers'] = len(recs)
        s['pooledAUC'] = _r(roc_auc_score(pl['y'], pl['p'])) if len(set(pl['y'])) > 1 else None
        if name != BENCHMARK:
            s['vsBenchmark'] = {k: _paired([r['methods'][name][k] - r['methods'][BENCHMARK][k] for r in per])
                                for k in ('brier', 'maeMarks', 'maeShare')}
            v = s['vsBenchmark']
            s['genuinelyBeatsBenchmark'] = bool(
                v['brier']['meanDiff'] is not None and v['maeShare']['meanDiff'] is not None
                and v['brier']['meanDiff'] < 0 and v['maeShare']['meanDiff'] < 0
                and any((v[k]['wilcoxonP'] is not None and v[k]['wilcoxonP'] < 0.05) for k in ('brier', 'maeShare')))
        methods[name] = s

    actual_app = np.array([(M[r['ti']] > 0) for r in per], dtype=float)
    actual_m = np.array([M[r['ti']] for r in per])
    per_topic = {}
    for name, te in topic_err.items():
        sq, am, as_ = np.array(te['sq']), np.array(te['am']), np.array(te['as'])
        per_topic[name] = [dict(topic=topics[j], brier=_r(sq[:, j].mean()), maeMarks=_r(am[:, j].mean()),
                                maeShare=_r(as_[:, j].mean())) for j in range(len(topics))]
    topic_actuals = [dict(topic=topics[j], appearRate=_r(actual_app[:, j].mean()), meanMarks=_r(actual_m[:, j].mean()))
                     for j in range(len(topics))] if per else []

    base = float(np.mean(pooled[BENCHMARK]['y'])) if pooled else None
    pid = lambda i: papers[i]['paperId']  # noqa: E731
    return dict(
        benchmark=BENCHMARK, minTrainPapers=min_train, testPapers=len(per), baseRateAppear=_r(base),
        folds=[dict(testPaperId=pid(r['ti']), testTotalMarks=float(T[r['ti']]), trainPaperIds=[pid(i) for i in r['trainedOn']])
               for r in per],
        sameFoldsForAllMethods=True,
        methods=methods,
        beatsRule=BEATS_RULE,
        perPaper=[{'paperId': pid(r['ti']), 'trainPapers': len(r['trainedOn']), 'totalMarks': float(T[r['ti']]),
                   'maeMarks': {k: _r(v['maeMarks']) for k, v in r['methods'].items()},
                   'maeShare': {k: _r(v['maeShare']) for k, v in r['methods'].items()},
                   'brier': {k: _r(v['brier']) for k, v in r['methods'].items()}} for r in per],
        perTopic=per_topic, topicActuals=topic_actuals,
        nestedHalfLife=dict(
            grid=[_hl(h) for h in HALF_LIFE_GRID], procedure=SELECTION_PROCEDURE,
            perFold=[dict(testPaperId=pid(r['ti']), halfLifeAppear=_hl(r['selection']['halfLifeAppear']),
                          halfLifeShare=_hl(r['selection']['halfLifeShare']), innerFolds=r['selection']['innerFolds'])
                     for r in per]),
        testTotalAssumption='The declared total of the test paper is treated as known (printed on the paper).',
        note='Rolling origin over a small sample (each fold tests one paper); differences between methods are weak '
             'evidence. Comparisons are not replacements for the benchmark unless they meet beatsRule.',
    )


# ── prediction ─────────────────────────────────────────────────────────────────────────────────
def _r(x, nd=4):
    if x is None or (isinstance(x, float) and np.isnan(x)):
        return None
    return round(float(x), nd)


def _hl(h):
    """JSON-safe half-life: the plain mean (inf) is reported as null."""
    return None if np.isinf(h) else float(h)


def _pct(a):
    return np.percentile(a, [10, 50, 90], axis=0)


def predict(baseline, term=None, min_confidence='low', seed=7, simulations=20000, include_backtest=True,
            target_total=None):
    if min_confidence not in ('low', 'medium', 'high'):
        raise PredictorError('INVALID_ARGUMENT', 'min_confidence must be low, medium or high', 5)
    if term is not None and term not in TERMS:
        raise PredictorError('INVALID_ARGUMENT', 'term must be jan, may or sep', 5)
    if not (1000 <= int(simulations) <= 100000):
        raise PredictorError('INVALID_ARGUMENT', 'simulations must be between 1000 and 100000', 5)
    if target_total is not None and not (0 < float(target_total) <= 200):
        raise PredictorError('INVALID_ARGUMENT', 'target_total must be > 0 and <= 200', 5)
    papers, topics, M = marks_matrix(baseline, min_confidence)
    if len(papers) < 2:
        raise PredictorError('INVALID_ARGUMENT', 'baseline needs at least 2 papers', 5)
    T = paper_totals(papers)
    S = M / T[:, None]
    names = {t['slug']: t['name'] for t in baseline['topics']}
    last = papers[-1]
    target_term = term or NEXT_TERM[last['term']]
    tt = None if target_total is None else float(target_total)
    est = estimate(M, papers, list(range(len(papers))), target_term, target_total=tt, nested=True)
    p_b, m_b = est[BENCHMARK]['p'], est[BENCHMARK]['marks']
    share_paper = est['recency_ewma_share']['share']  # EWMA (benchmark half-life) of marks / declared paper total
    nest, sel = est[NESTED], est[NESTED]['selection']

    # Monte Carlo ranges around the benchmark: one resampled past paper per topic and simulation, so raw marks and
    # share-of-total come from the same draw. (Index draws are identical to the earlier value draws: same numbers.)
    rng = np.random.default_rng(seed)
    nsim, N = int(simulations), len(papers)
    sims, sims_s = np.zeros((nsim, len(topics))), np.zeros((nsim, len(topics)))
    wts = 0.5 ** (np.arange(N)[::-1] / HALF_LIFE)
    for j in range(len(topics)):
        present = np.nonzero(M[:, j] > 0)[0]
        if len(present):
            k = rng.choice(present, size=nsim, p=wts[present] / wts[present].sum())
            on = rng.random(nsim) < p_b[j]
            sims[:, j], sims_s[:, j] = M[k, j] * on, S[k, j] * on
    pct, pct_s = _pct(sims), _pct(sims_s)
    share = m_b / m_b.sum() if m_b.sum() > 0 else np.zeros_like(m_b)

    preds = []
    for rank, j in enumerate(sorted(range(len(topics)), key=lambda j: (-m_b[j], topics[j])), 1):
        comparison = {label: {'pAppear': _r(est[k]['p'][j]), 'expectedMarks': _r(est[k]['marks'][j])}
                      for k, label in (('frequency', 'frequency'), ('logistic_ridge', 'logisticRidge')) if k in est}
        comparison['recencyShareNested'] = dict(
            pAppear=_r(nest['p'][j]), expectedShareOfPaper=_r(nest['share'][j]),
            halfLifeAppear=_hl(sel['halfLifeAppear']), halfLifeShare=_hl(sel['halfLifeShare']))
        pr = dict(
            rank=rank, topic=topics[j], name=names.get(topics[j], topics[j]),
            pAppear=_r(p_b[j]), expectedMarks=_r(m_b[j]), expectedShare=_r(share[j]),
            expectedShareOfPaper=_r(share_paper[j]),
            range=dict(p10=_r(pct[0, j]), p50=_r(pct[1, j]), p90=_r(pct[2, j]), approximate=True),
            shareRange=dict(p10=_r(pct_s[0, j]), p50=_r(pct_s[1, j]), p90=_r(pct_s[2, j]), approximate=True),
            pAtLeast5=_r((sims[:, j] >= 5).mean()), pAtLeast10=_r((sims[:, j] >= 10).mean()),
            comparison=comparison,
        )
        if tt is not None:
            pr['expectedMarksAtTarget'] = _r(share_paper[j] * tt)
            pr['rangeAtTarget'] = dict(p10=_r(pct_s[0, j] * tt), p50=_r(pct_s[1, j] * tt), p90=_r(pct_s[2, j] * tt),
                                       approximate=True)
        preds.append(pr)

    cap = max(p['totalMarks'] for p in papers)
    tot = np.minimum(sims.sum(1), cap)
    all_marks = {p['paperId']: 0.0 for p in papers}
    for q in baseline['questions']:
        if q['paperId'] in all_marks:
            all_marks[q['paperId']] += float(q['marks'])
    coverage = float(M.sum() / sum(all_marks.values())) if sum(all_marks.values()) else 0.0
    totals_txt = ', '.join(sorted({f"{p['totalMarks']:g}" for p in papers}, key=float))

    out = dict(
        subjectCode=baseline['subjectCode'], assessmentCode=baseline['assessmentCode'],
        baseline=dict(id=baseline['id'], sha256=baseline['_sha256'], frozenAt=baseline.get('frozenAt'), papers=N,
                      paperTotals=[{'paperId': p['paperId'], 'examDate': p['examDate'], 'term': p['term'],
                                    'totalMarks': p['totalMarks'], 'holdout': p['holdout']} for p in papers],
                      labelling=baseline.get('labelling'), labelledMarksCoverage=_r(coverage)),
        target=dict(term=target_term, after=last['examDate'], termSource='request' if term else 'rotation',
                    totalMarks=tt, totalSource='request' if tt is not None else 'unspecified',
                    totalNote=None if tt is not None else
                    f'No target paper total given and none is assumed (historical totals: {totals_txt}). '
                    'Use expectedShareOfPaper, or pass a target total to get expectedMarksAtTarget.'),
        method=dict(benchmark=BENCHMARK, halfLifePapers=HALF_LIFE, halfLifeProvenance=HALF_LIFE_PROVENANCE,
                    halfLifeSelection=dict(
                        usedBy=NESTED, grid=[_hl(h) for h in HALF_LIFE_GRID], procedure=SELECTION_PROCEDURE,
                        selectedOnAllPapers=dict(halfLifeAppear=_hl(sel['halfLifeAppear']),
                                                 halfLifeShare=_hl(sel['halfLifeShare']), innerFolds=sel['innerFolds'])),
                    minConfidence=min_confidence,
                    ranges='monte-carlo', rangesQuality='APPROXIMATE AND UNCERTAIN', rangesNote=RANGES_NOTE.format(n=N),
                    simulations=nsim, seed=seed,
                    comparisons=[k for k in ('frequency', 'logistic_ridge', NESTED) if k in est]),
        fieldNotes=FIELD_NOTES,
        predictions=preds,
        totalLabelledMarks=dict(p10=_r(np.percentile(tot, 10)), p50=_r(np.median(tot)), p90=_r(np.percentile(tot, 90)),
                                cap=cap, approximate=True,
                                note='APPROXIMATE: independent draws per topic, capped at the largest historical paper total'),
        caveats=[
            f'{N} papers is a small sample; see backtest for the only accuracy evidence.',
            RANGES_NOTE.format(n=N),
            'Topic labels are MODEL-proposed (keyword heuristic) against an unapproved draft catalog.',
            'Marks are of labelled questions only; unlabelled and image-only marks are missing, not redistributed.',
            f'Paper totals vary ({totals_txt}); no paper is assumed to be worth 50. expectedMarks is in historical raw '
            'marks; expectedShareOfPaper is the fraction of a paper\'s declared total and is the scale-free view.',
            'The benchmark is recency_ewma; frequency, logisticRidge and recencyShareNested are comparisons and are '
            'not claimed to be better.',
            HALF_LIFE_PROVENANCE,
            'Answer keys used during extraction are unofficial; 2026 papers are holdout and never train a 2026 backtest.',
        ] + ([f"Paper {p['paperId']} has a month-only date ({p['examDate']}); ordering assumes mid-month."
              for p in papers if len(p['examDate']) != 10]),
    )
    if include_backtest:
        out['backtest'] = backtest(M, papers, topics)
    return out


class _ArgParser(argparse.ArgumentParser):
    """Bad arguments exit 5 (INVALID_ARGUMENT) with the same JSON error shape, not argparse's exit 2."""
    def error(self, message):
        sys.stderr.write(json.dumps({'error': {'code': 'INVALID_ARGUMENT', 'message': message}}) + '\n')
        sys.exit(5)


def main(argv=None):
    ap = _ArgParser(description=__doc__.split('\n')[1])
    ap.add_argument('--baseline', required=True)
    ap.add_argument('--term', choices=TERMS)
    ap.add_argument('--min-confidence', default='low', choices=['low', 'medium', 'high'])
    ap.add_argument('--seed', type=int, default=7)
    ap.add_argument('--simulations', type=int, default=20000)
    ap.add_argument('--no-backtest', action='store_true')
    ap.add_argument('--target-total', type=float, default=None)
    a = ap.parse_args(argv)
    try:
        result = predict(load_baseline(a.baseline), term=a.term, min_confidence=a.min_confidence, seed=a.seed,
                         simulations=a.simulations, include_backtest=not a.no_backtest,
                         target_total=a.target_total)
    except PredictorError as e:
        sys.stderr.write(json.dumps({'error': {'code': e.code, 'message': str(e)}}) + '\n')
        return e.exit_code
    except Exception as e:  # noqa: BLE001 - surfaced as a generic failure; details stay on stderr
        sys.stderr.write(json.dumps({'error': {'code': 'PREDICTOR_FAILED', 'message': type(e).__name__}}) + '\n')
        return 1
    sys.stdout.write(json.dumps(result, allow_nan=False) + '\n')
    return 0


if __name__ == '__main__':
    sys.exit(main())
