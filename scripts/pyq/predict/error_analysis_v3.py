#!/usr/bin/env python3
"""Model v3 error analysis (READ-ONLY). Investigates the champion's (recency EWMA, half-life 2) errors.

Reads the frozen baseline v1 (integrity-checked through predictor.load_baseline) and, for the second-best keyword topic,
the topicProposal.scores stored in each paper's source JSON (the file and sha256 named by the baseline). Writes one JSON
file of results into a NEW directory and refuses to overwrite anything. Changes no model, snapshot or source file.

Every backtest number uses predictor.training_indices with min_train=3: the same 9 chronological folds as v2.
Relabelling sensitivities change the target as well as the inputs, so they measure sensitivity, not improvement.
No question text is written: questions are identified by paper id and question number only.

Usage: python3 -I scripts/pyq/predict/error_analysis_v3.py <new-output-dir>
"""
import hashlib
import json
import os
import sys
from collections import Counter, defaultdict

import numpy as np
from scipy import stats

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import predictor as P  # noqa: E402

ROOT = os.path.abspath(os.path.join(HERE, '..', '..', '..'))
QDIR = os.path.join(ROOT, 'academic-data', 'MAD1', 'QUIZ_1')
BDIR = os.path.join(QDIR, 'baseline', 'v1')
MIN_TRAIN = 3


def r(x, nd=3):
    if x is None:
        return None
    x = float(x)
    return None if not np.isfinite(x) else round(x, nd)


def sh(slug):
    return slug[:3] if slug else None


# ── load ───────────────────────────────────────────────────────────────────────────────────────
def load():
    b = P.load_baseline(BDIR)
    papers, topics, M = P.marks_matrix(b, 'low')
    T = P.paper_totals(papers)
    rich = {}
    with open(os.path.join(BDIR, 'questions.jsonl')) as fh:
        for line in fh:
            q = json.loads(line)
            rich[(q['paperId'], q['number'])] = q
    proposals, sha_ok = {}, {}
    for p in papers:
        path = os.path.join(QDIR, p['sourceFile'])
        with open(path, 'rb') as fh:
            raw = fh.read()
        sha_ok[p['paperId']] = hashlib.sha256(raw).hexdigest() == p['sourceSha256']
        doc = json.loads(raw)

        def walk(qs):
            for q in qs:
                if q.get('subQuestions'):
                    walk(q['subQuestions'])
                else:
                    proposals[(p['paperId'], str(q['number']))] = (q.get('metadata') or {}).get('topicProposal') or {}
        walk(doc['questions'])
    qs = []
    for q in b['questions']:
        q = dict(q)
        rq = rich.get((q['paperId'], q['number']), {})
        prop = proposals.get((q['paperId'], q['number']), {})
        scores = {t: 0 for t in topics}
        scores.update(prop.get('scores') or {})
        ranked = sorted(topics, key=lambda t: -scores[t])  # stable: same tie order as generate.mjs (w01 first)
        top = q['topicModel']
        alt = [t for t in ranked if t != top and scores[t] > 0]
        q.update(
            scores=scores, second=alt[0] if alt else None,
            topScore=scores[top] if top else 0, secondScore=scores[alt[0]] if alt else 0,
            tieAtTop=bool(top and alt and scores[alt[0]] == scores[top]),
            proposalFound=bool(prop), proposalAgrees=(prop.get('confidence') == q['topicConfidence']),
            figure=bool(rq.get('stemHasFigure') or rq.get('groupStemHasFigure') or rq.get('optionsWithFigure')),
            markBucket=('2' if q['marks'] <= 2.5 else '3' if q['marks'] <= 3 else '4+'),
        )
        qs.append(q)
    return b, papers, topics, M, T, qs, sha_ok


def matrix_from(qs, papers, topics, label_of):
    """papers x topics marks matrix with label_of(q) -> slug or None."""
    row = {p['paperId']: i for i, p in enumerate(papers)}
    col = {t: j for j, t in enumerate(topics)}
    M = np.zeros((len(papers), len(topics)))
    for q in qs:
        t = label_of(q)
        if t is not None:
            M[row[q['paperId']], col[t]] += float(q['marks'])
    return M


def folds(papers):
    out = [(ti, P.training_indices(papers, ti)) for ti in range(len(papers))]
    return [(ti, idx) for ti, idx in out if len(idx) >= MIN_TRAIN]


def champion_eval(M, T, papers):
    """Champion only (recency EWMA, fixed half-life 2) on the identical folds."""
    S = M / T[:, None]
    rows = []
    for ti, idx in folds(papers):
        pm = P.ewma(M[idx])
        pa = np.clip(P.ewma((M[idx] > 0).astype(float)), 1e-3, 1 - 1e-3)
        rows.append(dict(ti=ti, pred=pm, act=M[ti], predShare=pm / T[ti], actShare=S[ti], p=pa, app=(M[ti] > 0)))
    err = np.array([np.abs(x['pred'] - x['act']) for x in rows])
    errs = np.array([np.abs(x['predShare'] - x['actShare']) for x in rows])
    bri = np.array([(x['p'] - x['app']) ** 2 for x in rows])
    return dict(rows=rows, maeTopic=err.mean(0), maeMarks=err.mean(), maeShare=errs.mean(), brier=bri.mean(),
                maeShareTopic=errs.mean(0))


def served(M):
    """Champion served prediction (trained on all papers, as predictor.predict does)."""
    return P.ewma(M)


def var_decomp(components, total):
    """Share of Var(total) attributable to each component: Cov(c, total) / Var(total) (sums to 1)."""
    v = np.var(total)
    return {k: (r(np.cov(c, total, bias=True)[0, 1] / v) if v > 0 else None) for k, c in components.items()}


# ── analyses ───────────────────────────────────────────────────────────────────────────────────
def a1_w01(papers, topics, M, T, qs, ev):
    j = topics.index(next(t for t in topics if t.startswith('w01')))
    pid = [p['paperId'] for p in papers]
    row = {p: i for i, p in enumerate(pid)}
    n = len(papers)

    def comp(key_fn, keys):
        out = {k: np.zeros(n) for k in keys}
        for q in qs:
            if q['topicModel'] == topics[j]:
                out[key_fn(q)][row[q['paperId']]] += q['marks']
        return out

    by_conf = comp(lambda q: q['topicConfidence'], ['high', 'medium', 'low'])
    by_type = comp(lambda q: q['type'], ['MCQ', 'MSQ', 'NAT'])
    by_size = comp(lambda q: q['markBucket'], ['2', '3', '4+'])
    by_tie = comp(lambda q: 'tieWonByOrder' if q['tieAtTop'] else 'outright', ['tieWonByOrder', 'outright'])
    by_text = comp(lambda q: 'stemTextMissing' if q['stemTextMissing'] else 'stemText', ['stemTextMissing', 'stemText'])
    w = M[:, j]
    test = [x['ti'] for x in ev['rows']]
    unl = np.array([T[i] - M[i].sum() for i in range(n)])

    fold_tab = []
    for x in ev['rows']:
        i = x['ti']
        fold_tab.append(dict(
            paper=pid[i], total=T[i], trainPapers=len(P.training_indices(papers, i)),
            w01Actual=r(x['act'][j], 2), w01Pred=r(x['pred'][j], 2), w01Err=r(x['act'][j] - x['pred'][j], 2),
            w01High=r(by_conf['high'][i], 1), w01Medium=r(by_conf['medium'][i], 1), w01Low=r(by_conf['low'][i], 1),
            w01TieWon=r(by_tie['tieWonByOrder'][i], 1),
            w01TextMissing=r(by_text['stemTextMissing'][i], 1),
            labelledActual=r(M[i].sum(), 1), labelledPred=r(x['pred'].sum(), 2), unlabelled=r(unl[i], 1),
            errByTopic={sh(t): r(x['act'][k] - x['pred'][k], 2) for k, t in enumerate(topics)}))

    resid = np.array([x['act'] - x['pred'] for x in ev['rows']])
    res_corr = {f'{sh(topics[a])}~{sh(topics[c])}': r(stats.pearsonr(resid[:, a], resid[:, c])[0])
                for a in range(len(topics)) for c in range(a + 1, len(topics))
                if np.std(resid[:, a]) > 0 and np.std(resid[:, c]) > 0}
    # how much of the w01 error is allocation between w01 and its neighbours vs level of labelled coverage
    k2 = topics.index(next(t for t in topics if t.startswith('w02')))
    k3 = topics.index(next(t for t in topics if t.startswith('w03')))
    pooled = dict(
        maeW01=r(np.abs(resid[:, j]).mean(), 2), maeW02=r(np.abs(resid[:, k2]).mean(), 2),
        maeW01plusW02Separate=r(np.abs(resid[:, j]).mean() + np.abs(resid[:, k2]).mean(), 2),
        maeW01plusW02Pooled=r(np.abs(resid[:, j] + resid[:, k2]).mean(), 2),
        maeW01W02W03Pooled=r(np.abs(resid[:, j] + resid[:, k2] + resid[:, k3]).mean(), 2),
        maeCoverage=r(np.abs(resid.sum(1)).mean(), 2))

    wt = w[test]
    diag = dict(
        w01MarksAllPapers=[r(v, 1) for v in w], w01SharePerPaper=[r(v, 3) for v in w / T],
        sdAllPapers=r(np.std(w, ddof=1), 2), sdTestPapers=r(np.std(wt, ddof=1), 2),
        rangeTestPapers=[r(wt.min(), 1), r(wt.max(), 1)],
        hindsightConstantMeanMAE=r(np.abs(wt - wt.mean()).mean(), 2),
        hindsightConstantMedianMAE=r(np.abs(wt - np.median(wt)).mean(), 2),
        trendSpearmanVsTime=r(stats.spearmanr(np.arange(n), w).statistic),
        trendSpearmanP=r(stats.spearmanr(np.arange(n), w).pvalue),
        lag1Autocorr=r(stats.pearsonr(w[:-1], w[1:])[0]),
        lag1AutocorrP=r(stats.pearsonr(w[:-1], w[1:])[1]),
        note='hindsight* use the test papers themselves: a floor-like reference for a constant forecaster, not a method.')

    w01q = [q for q in qs if q['topicModel'] == topics[j]]
    shares = dict(
        questions=len(w01q), marks=r(sum(q['marks'] for q in w01q), 1),
        byConfidence={k: r(sum(q['marks'] for q in w01q if q['topicConfidence'] == k), 1) for k in ('high', 'medium', 'low')},
        tieWonByOrder=dict(n=sum(q['tieAtTop'] for q in w01q), marks=r(sum(q['marks'] for q in w01q if q['tieAtTop']), 1)),
        stemTextMissing=dict(n=sum(q['stemTextMissing'] for q in w01q),
                             marks=r(sum(q['marks'] for q in w01q if q['stemTextMissing']), 1)),
        withFigure=dict(n=sum(q['figure'] for q in w01q), marks=r(sum(q['marks'] for q in w01q if q['figure']), 1)),
        secondTopicOfLowMedium=dict(Counter(sh(q['second']) for q in w01q if q['topicConfidence'] in ('low', 'medium'))))

    # w01 champion MAE when the target uses only medium+ or high-confidence labels (target changes: sensitivity only)
    alt = {}
    for mc in ('medium', 'high'):
        _, _, Mc = P.marks_matrix({'papers': papers, 'topics': [{'slug': t} for t in topics], 'questions': qs}, mc)
        e = champion_eval(Mc, T, papers)
        alt[mc] = dict(w01MAE=r(e['maeTopic'][j], 2), w01SD=r(np.std(Mc[test, j], ddof=1), 2),
                       maeMarksAllTopics=r(e['maeMarks'], 2), maeShare=r(e['maeShare'], 4))
    test_idx = np.array(test)
    return dict(
        foldTable=fold_tab, residualCorrelation=res_corr, pooledError=pooled, diagnostics=diag, w01Composition=shares,
        varianceShareOfW01Marks=dict(
            allPapers=dict(byConfidence=var_decomp(by_conf, w), byType=var_decomp(by_type, w),
                           byMarkSize=var_decomp(by_size, w), byTie=var_decomp(by_tie, w),
                           byStemText=var_decomp(by_text, w)),
            testPapers=dict(byConfidence=var_decomp({k: v[test_idx] for k, v in by_conf.items()}, w[test_idx]),
                            byTie=var_decomp({k: v[test_idx] for k, v in by_tie.items()}, w[test_idx]))),
        championW01MAEWhenTargetUses=alt)


def a2_types(papers, topics, M, qs):
    pid = [p['paperId'] for p in papers]
    row = {p: i for i, p in enumerate(pid)}
    n = len(papers)
    out = {}
    for j, t in enumerate(topics):
        tq = [q for q in qs if q['topicModel'] == t]
        by_type = {k: np.zeros(n) for k in ('MCQ', 'MSQ', 'NAT')}
        by_size = {k: np.zeros(n) for k in ('2', '3', '4+')}
        cnt = np.zeros(n)
        for q in tq:
            i = row[q['paperId']]
            by_type[q['type']][i] += q['marks']; by_size[q['markBucket']][i] += q['marks']; cnt[i] += 1
        w = M[:, j]
        r2 = stats.pearsonr(cnt, w)[0] ** 2 if np.std(cnt) > 0 and np.std(w) > 0 else None
        out[sh(t)] = dict(
            questions=len(tq), marks=r(w.sum(), 1),
            typeCounts=dict(Counter(q['type'] for q in tq)),
            marksByType={k: r(v.sum(), 1) for k, v in by_type.items()},
            meanMarksPerQuestionByType={k: r(np.mean([q['marks'] for q in tq if q['type'] == k]), 2)
                                        for k in ('MCQ', 'MSQ', 'NAT') if any(q['type'] == k for q in tq)},
            sdMarksAcrossPapers=r(np.std(w, ddof=1), 2),
            varianceShareByType=var_decomp(by_type, w),
            varianceShareByMarkSize=var_decomp(by_size, w),
            r2MarksOnQuestionCount=r(r2),
            perPaperMSQMarks=[r(v, 1) for v in by_type['MSQ']],
            perPaperQuestionCount=[int(v) for v in cnt])
    tm = Counter((q['type'], q['marks']) for q in qs)
    return dict(byTopic=out, typeByMarksCrosstab={f'{k[0]}@{k[1]:g}': v for k, v in sorted(tm.items())},
                typeVsMarksIndependence=_chi2(qs))


def _chi2(qs):
    types, buckets = ['MCQ', 'MSQ', 'NAT'], ['2', '3', '4+']
    tab = np.array([[sum(1 for q in qs if q['type'] == t and q['markBucket'] == b) for b in buckets] for t in types])
    tab = tab[tab.sum(1) > 0]
    chi = stats.chi2_contingency(tab)
    return dict(table={'rows': types, 'cols': buckets, 'counts': tab.tolist()}, chi2=r(chi.statistic), p=r(chi.pvalue),
                note='small expected counts (NAT); indicative only')


def a3_format(papers, topics, M, T, qs):
    pid = [p['paperId'] for p in papers]
    tab = []
    for i, p in enumerate(papers):
        pq = [q for q in qs if q['paperId'] == p['paperId']]
        tab.append(dict(
            paper=pid[i], term=p['term'], holdout=p['holdout'], total=T[i], questions=len(pq),
            markValues={f'{k:g}': v for k, v in sorted(Counter(q['marks'] for q in pq).items())},
            types=dict(Counter(q['type'] for q in pq)), sumOfQuestionMarks=r(sum(q['marks'] for q in pq), 1),
            labelled=r(M[i].sum(), 1), unlabelled=r(T[i] - M[i].sum(), 1),
            lowConfMarks=r(sum(q['marks'] for q in pq if q['topicConfidence'] == 'low'), 1),
            shares={sh(t): r(M[i, j] / T[i]) for j, t in enumerate(topics)},
            marks={sh(t): r(M[i, j], 1) for j, t in enumerate(topics)}))
    S = M / T[:, None]
    hold = np.array([p['holdout'] for p in papers])
    pre, post = S[~hold], S[hold]
    z = {sh(t): [r((post[k, j] - pre[:, j].mean()) / pre[:, j].std(ddof=1)) if pre[:, j].std(ddof=1) > 0 else None
                 for k in range(len(post))] for j, t in enumerate(topics)}
    terms = [p['term'] for p in papers]
    kw = {}
    for j, t in enumerate(topics):
        groups = [S[[i for i in range(len(papers)) if terms[i] == tm], j] for tm in P.TERMS]
        try:
            kw[sh(t)] = r(stats.kruskal(*groups).pvalue)
        except ValueError:
            kw[sh(t)] = None
    # share vs marks: is a topic's share more stable than its raw marks? (coefficient of variation)
    cv = {sh(t): dict(marks=r(M[:, j].std(ddof=1) / M[:, j].mean()) if M[:, j].mean() else None,
                      share=r(S[:, j].std(ddof=1) / S[:, j].mean()) if S[:, j].mean() else None)
          for j, t in enumerate(topics)}
    # mark value per question by year
    by_year = defaultdict(Counter)
    for q in qs:
        by_year[q['paperId'].split('_')[3][:4]][q['marks']] += 1
    return dict(
        perPaper=tab,
        holdoutShareZScoresVsPre2026=z,
        termEffectKruskalP=kw,
        coefficientOfVariation=cv,
        markValuesByYear={y: {f'{k:g}': v for k, v in sorted(c.items())} for y, c in sorted(by_year.items())},
        note='Only two papers (both 2026 holdout) have totals other than 50, so a total effect cannot be separated from '
             'a 2026 (format/time) effect; with 3-4 papers per term the term test has very low power.')


def a4_cooccurrence(papers, topics, M, T, ev):
    S = M / T[:, None]
    k = len(topics)
    lab = [sh(t) for t in topics]
    app = (M > 0)
    co = {f'{lab[a]}&{lab[c]}': int((app[:, a] & app[:, c]).sum()) for a in range(k) for c in range(a + 1, k)}
    w45 = [lab.index('w04'), lab.index('w05')]
    ct = np.array([[int(((app[:, w45[0]] == x) & (app[:, w45[1]] == y)).sum()) for y in (True, False)]
                   for x in (True, False)])
    fisher = stats.fisher_exact(ct)

    def corr(X):
        out = {}
        for a in range(k):
            for c in range(a + 1, k):
                if np.std(X[:, a]) > 0 and np.std(X[:, c]) > 0:
                    rr, pp = stats.spearmanr(X[:, a], X[:, c])
                    out[f'{lab[a]}~{lab[c]}'] = dict(rho=r(rr), p=r(pp))
        return out
    # lag-1 cross correlation of shares: does topic a in paper t-1 relate to topic c in paper t?
    lag = {}
    for a in range(k):
        for c in range(k):
            x, y = S[:-1, a], S[1:, c]
            if np.std(x) > 0 and np.std(y) > 0:
                rr, pp = stats.spearmanr(x, y)
                lag[f'{lab[a]}(t-1)->{lab[c]}(t)'] = dict(rho=r(rr), p=r(pp))
    sig = {kk: v for kk, v in lag.items() if v['p'] is not None and v['p'] < 0.05}
    # closure: expected average correlation for k parts constrained to a common sum is about -1/(k-1)
    return dict(
        appearanceCoOccurrence=co, papers=len(papers),
        w04w05Table=dict(rows='w04 present, absent', cols='w05 present, absent', counts=ct.tolist(),
                         fisherP=r(fisher.pvalue)),
        shareSpearman=corr(S), marksSpearman=corr(M),
        closureReferenceCorrelation=r(-1 / (k - 1)),
        lag1CrossSpearman=lag, lag1NominallySignificant=sig,
        lag1Tests=len(lag),
        note='12 papers; 25 lag tests at alpha 0.05 would give ~1.25 false positives by chance. Co-occurrence cannot move a '
             'point forecast unless something about the test paper is observed; it can only shape joint ranges or a '
             'constraint such as a fixed labelled total.')


def a5_sensitivity(papers, topics, M, T, qs, ev):
    base_served = served(M)
    base = dict(maeShare=ev['maeShare'], maeMarks=ev['maeMarks'], w01=ev['maeTopic'][0])
    lab = {id(q): q['topicModel'] for q in qs}
    hl = P.HALF_LIFE
    N = len(papers)
    row = {p['paperId']: i for i, p in enumerate(papers)}
    wts = 0.5 ** (np.arange(N)[::-1] / hl)
    recency_weight = wts / wts.sum()
    per_q = []
    for q in qs:
        if q['topicConfidence'] not in ('low', 'medium'):
            continue
        for action, target in (('drop', None), ('second', q['second'])):
            if action == 'second' and target is None:
                continue
            Mq = matrix_from(qs, papers, topics, lambda x, q=q, target=target: target if x is q else lab[id(x)])
            e = champion_eval(Mq, T, papers)
            d = served(Mq) - base_served
            per_q.append(dict(
                paper=q['paperId'], number=q['number'], marks=q['marks'], type=q['type'], conf=q['topicConfidence'],
                topic=sh(q['topicModel']), action=action, to=sh(target), scores={sh(k): v for k, v in q['scores'].items() if v},
                tieAtTop=q['tieAtTop'], stemTextMissing=q['stemTextMissing'],
                recencyWeight=r(recency_weight[row[q['paperId']]], 4),
                servedL1Shift=r(np.abs(d).sum(), 3), servedShift={sh(t): r(d[j], 3) for j, t in enumerate(topics) if abs(d[j]) > 1e-9},
                backtestDeltaMaeShare=r(e['maeShare'] - base['maeShare'], 5),
                backtestDeltaW01MAE=r(e['maeTopic'][0] - base['w01'], 3)))
    per_q.sort(key=lambda x: -x['servedL1Shift'])
    # scenario-level relabelling
    def scen(label_of):
        Mq = matrix_from(qs, papers, topics, label_of)
        e = champion_eval(Mq, T, papers)
        return dict(served={sh(t): r(v, 2) for t, v in zip(topics, served(Mq))},
                    maeMarksByTopic={sh(t): r(v, 2) for t, v in zip(topics, e['maeTopic'])},
                    maeMarks=r(e['maeMarks'], 3), maeShare=r(e['maeShare'], 4), brier=r(e['brier'], 4),
                    labelledMarksTotal=r(Mq.sum(), 1))
    scenarios = {
        'current (all low+)': scen(lambda q: q['topicModel']),
        'drop low': scen(lambda q: q['topicModel'] if q['topicConfidence'] in ('medium', 'high') else None),
        'drop low+medium': scen(lambda q: q['topicModel'] if q['topicConfidence'] == 'high' else None),
        'low -> second topic': scen(lambda q: (q['second'] or q['topicModel']) if q['topicConfidence'] == 'low' else q['topicModel']),
        'ties -> second topic': scen(lambda q: q['second'] if q['tieAtTop'] else q['topicModel']),
        'ties dropped': scen(lambda q: None if q['tieAtTop'] else q['topicModel']),
        'ties split equally (fractional)': None,
    }
    # fractional split among tied top topics (marks shared equally)
    Mf = np.zeros_like(M)
    col = {t: j for j, t in enumerate(topics)}
    for q in qs:
        if q['topicModel'] is None:
            continue
        if q['tieAtTop']:
            tied = [t for t in topics if q['scores'][t] == q['topScore']]
            for t in tied:
                Mf[row[q['paperId']], col[t]] += q['marks'] / len(tied)
        else:
            Mf[row[q['paperId']], col[q['topicModel']]] += q['marks']
    e = champion_eval(Mf, T, papers)
    scenarios['ties split equally (fractional)'] = dict(
        served={sh(t): r(v, 2) for t, v in zip(topics, served(Mf))},
        maeMarksByTopic={sh(t): r(v, 2) for t, v in zip(topics, e['maeTopic'])}, maeMarks=r(e['maeMarks'], 3),
        maeShare=r(e['maeShare'], 4), brier=r(e['brier'], 4), labelledMarksTotal=r(Mf.sum(), 1))
    ties = [q for q in qs if q['tieAtTop']]
    unl = [q for q in qs if q['topicModel'] is None]
    return dict(
        perQuestionTop25=per_q[:25], perQuestionEvaluated=len(per_q),
        reviewQueueTop15=_review_queue(per_q),
        scenarios=scenarios,
        ties=dict(n=len(ties), marks=r(sum(q['marks'] for q in ties), 1),
                  wonBy=dict(Counter(sh(q['topicModel']) for q in ties)),
                  tiedWith=dict(Counter(f"{sh(q['topicModel'])}/{sh(q['second'])}" for q in ties))),
        unlabelled=dict(n=len(unl), marks=r(sum(q['marks'] for q in unl), 1),
                        byPaper=dict(Counter(q['paperId'] for q in unl)),
                        stemTextMissing=sum(q['stemTextMissing'] for q in unl)),
        recencyWeights={papers[i]['paperId']: r(recency_weight[i], 4) for i in range(N)},
        note='Relabelling changes the backtest target as well as the inputs: delta MAE is sensitivity, never improvement.')


def _review_queue(per_q):
    """One row per question: the larger served shift of its two alternatives."""
    best = {}
    for x in per_q:
        k = (x['paper'], x['number'])
        if k not in best or x['servedL1Shift'] > best[k]['servedL1Shift']:
            best[k] = x
    rows = sorted(best.values(), key=lambda x: -x['servedL1Shift'])[:15]
    return [dict(paper=x['paper'], number=x['number'], marks=x['marks'], conf=x['conf'], topic=x['topic'],
                 alternative=x['to'] or 'unlabelled', servedL1Shift=x['servedL1Shift'], tieAtTop=x['tieAtTop'],
                 stemTextMissing=x['stemTextMissing']) for x in rows]


def main(argv):
    if len(argv) != 2:
        print(__doc__)
        return 2
    out_dir = os.path.abspath(argv[1])
    out = os.path.join(out_dir, 'error_analysis_v3.json')
    if os.path.exists(out):
        print(f'refusing to overwrite {out}', file=sys.stderr)
        return 1
    b, papers, topics, M, T, qs, sha_ok = load()
    ev = champion_eval(M, T, papers)
    bt = P.backtest(M, papers, topics, min_train=MIN_TRAIN)  # reference: must agree with champion_eval
    ref = {d['topic']: d['maeMarks'] for d in bt['perTopic'][P.BENCHMARK]}
    agree = all(abs(ref[t] - ev['maeTopic'][j]) < 1e-3 for j, t in enumerate(topics))
    if not agree:
        print('champion_eval disagrees with predictor.backtest', file=sys.stderr)
        return 1
    res = dict(
        schemaVersion=1, kind='model-v3-error-analysis', readOnly=True,
        baseline=dict(id=b['id'], sha256=b['_sha256'], labelling=b['labelling']),
        sourceJsonSha256Verified=all(sha_ok.values()),
        proposalsJoined=sum(q['proposalFound'] for q in qs), proposalConfidenceAgrees=sum(q['proposalAgrees'] for q in qs),
        questions=len(qs),
        champion=dict(method=P.BENCHMARK, halfLife=P.HALF_LIFE, minTrain=MIN_TRAIN,
                      folds=[papers[ti]['paperId'] for ti, _ in folds(papers)],
                      maeMarksByTopic={sh(t): r(v, 3) for t, v in zip(topics, ev['maeTopic'])},
                      maeShareByTopic={sh(t): r(v, 4) for t, v in zip(topics, ev['maeShareTopic'])},
                      maeMarks=r(ev['maeMarks'], 3), maeShare=r(ev['maeShare'], 4), brier=r(ev['brier'], 4),
                      agreesWithPredictorBacktest=agree),
        q1_w01=a1_w01(papers, topics, M, T, qs, ev),
        q2_questionTypes=a2_types(papers, topics, M, qs),
        q3_format=a3_format(papers, topics, M, T, qs),
        q4_cooccurrence=a4_cooccurrence(papers, topics, M, T, ev),
        q5_lowConfidence=a5_sensitivity(papers, topics, M, T, qs, ev),
    )
    os.makedirs(out_dir, exist_ok=True)
    with open(out, 'x') as fh:
        json.dump(res, fh, indent=1, default=lambda o: o.item() if hasattr(o, 'item') else str(o))
    os.chmod(out, 0o444)
    print(out)
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv))
