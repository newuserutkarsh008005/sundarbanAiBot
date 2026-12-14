#!/usr/bin/env python3
"""
MAD1 Quiz 1 predictive MVP (offline; numpy + scikit-learn only; never touches the database).

    python3 scripts/pyq/predict/mvp.py [--base academic-data/MAD1/QUIZ_1] [--seed 7]

Stages (all outputs go to <base>/analysis/, created fresh each run):
  1. consolidate  latest json/<id>[.vN].json per paper -> one row per leaf question (dataset.jsonl / dataset.csv).
                  Image-only / unlabelled content is kept as explicitly missing; nothing is invented.
  2. analyse      topic frequency, marks, recency, coverage (analysis.json + section in REPORT.md).
  3. backtest     rolling-origin, chronological: the test paper is never in its own training set, and
                  2026 papers (holdout-2026) are never in training when a 2026 paper is the test paper.
                  Compares frequency, recency (EWMA), Logistic Regression (appearance) and Ridge (marks).
  4. predict      ranked topics and Monte-Carlo marks distribution for the next Quiz 1.
  5. mock         one sample mock test assembled from verbatim past questions (text-complete only).

Topic labels are MODEL-proposed (keyword heuristic) against the UNAPPROVED week-level draft catalog.
Third-party answers are unofficial and unverified.
"""
import argparse, csv, glob, json, math, os, re, shutil
from collections import Counter, defaultdict

import numpy as np
from sklearn.linear_model import LogisticRegression, Ridge
from sklearn.metrics import brier_score_loss, roc_auc_score
from scipy.stats import spearmanr

ap = argparse.ArgumentParser()
ap.add_argument('--base', default='academic-data/MAD1/QUIZ_1')
ap.add_argument('--catalog', default='academic-data/MAD1/catalog-draft/MAD1.catalog.draft.json')
ap.add_argument('--seed', type=int, default=7)
ap.add_argument('--min-train', type=int, default=3)
ap.add_argument('--min-confidence', default='low', choices=['low', 'medium', 'high'],
                help='topic labels below this confidence are treated as missing')
args = ap.parse_args()
OUT = os.path.join(args.base, 'analysis')
if os.path.exists(OUT):
    shutil.rmtree(OUT)  # derived artefacts only; fully regenerated
os.makedirs(OUT)
RNG = np.random.default_rng(args.seed)
CONF_RANK = {'none': 0, 'low': 1, 'medium': 2, 'high': 3}
FIG = re.compile(r'\[\[FIGURE [^\]]+\]\]')
EMAIL = re.compile(r'[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.(com|org|net|edu|in|io|ac\.in)\b|iitm\.ac\.in', re.I)
report = []
w = report.append

catalog = json.load(open(args.catalog))
TOPIC_NAME = {t['slug']: t['name'] for t in catalog['topics']}

# ── 1. consolidate ──────────────────────────────────────────────────────────────────────────────
def latest_versions():
    best = {}
    for f in glob.glob(os.path.join(args.base, 'json', '*.json')):
        m = re.match(r'(.+?)(?:\.v(\d+))?\.json$', os.path.basename(f))
        pid, v = m.group(1), int(m.group(2) or 1)
        if pid not in best or v > best[pid][0]:
            best[pid] = (v, f)
    return best

def sort_date(d):  # '2026-07' (unresolved day, OI-002) sorts mid-month; both candidates give the same order
    return d if len(d) == 10 else d + '-15'

rows, papers = [], []
for pid, (ver, f) in sorted(latest_versions().items(), key=lambda kv: sort_date(json.load(open(kv[1][1]))['paper']['examDate'])):
    body = json.load(open(f))
    P = body['paper']
    split = (P.get('metadata') or {}).get('dataSplit') or {}
    holdout = bool(split.get('holdout')) or P['examDate'].startswith('2026')
    papers.append(dict(paperId=pid, version=ver, file=os.path.relpath(f, args.base), examDate=P['examDate'],
                       sortDate=sort_date(P['examDate']), year=int(P['examDate'][:4]), term=P['term'],
                       totalMarks=P['totalMarks'], holdout=holdout))

    def leaves(qs, group=None):
        for q in qs:
            if q.get('subQuestions'):
                yield from leaves(q['subQuestions'], group=dict(number=q['number'], stem=q.get('stem', '')))
            else:
                yield q, group

    for q, group in leaves(body['questions']):
        md = q.get('metadata') or {}
        tp = md.get('topicProposal') or {}
        conf = tp.get('confidence') or 'none'
        topics = [t['slug'] for t in (q.get('topics') or [])]
        topic = topics[0] if topics and CONF_RANK.get(conf, 0) >= CONF_RANK[args.min_confidence] else None
        stem = q.get('stem') or ''
        opts = q.get('options') or []
        stem_text = FIG.sub('', stem).strip()
        n_fig_opts = sum(1 for o in opts if FIG.search(o.get('text') or ''))
        flags = (md.get('extraction') or {}).get('flags') or []
        tpa = md.get('thirdPartyAnswer') or {}
        rows.append(dict(
            paperId=pid, examDate=P['examDate'], sortDate=sort_date(P['examDate']), year=int(P['examDate'][:4]),
            term=P['term'], holdout=holdout, number=q['number'], group=group['number'] if group else None,
            type=q.get('type'), marks=float(q.get('marks') or 0), topic=topic, topicModel=topics[0] if topics else None,
            topicConfidence=conf, topicSource='MODEL' if topics else None,
            stemHasFigure=bool(FIG.search(stem)), stemTextMissing=len(stem_text) < 15,
            groupStemHasFigure=bool(group and FIG.search(group['stem'])),
            optionsWithFigure=n_fig_opts, nOptions=len(opts),
            textComplete=(not FIG.search(stem)) and n_fig_opts == 0 and not (group and FIG.search(group['stem'])),
            extractionFlags=len(flags), thirdPartyAnswer=tpa.get('keys'),
            stem=stem, options=opts, groupStem=group['stem'] if group else None,
        ))

for r in rows:  # watermark guard: no e-mail-like token may reach derived files
    assert not EMAIL.search(json.dumps(r)), f"e-mail-like token in {r['paperId']} Q{r['number']}"

with open(os.path.join(OUT, 'dataset.jsonl'), 'w') as fh:
    for r in rows:
        fh.write(json.dumps(r, ensure_ascii=False) + '\n')
CSV_COLS = ['paperId', 'examDate', 'year', 'term', 'holdout', 'number', 'group', 'type', 'marks', 'topic', 'topicModel',
            'topicConfidence', 'stemHasFigure', 'stemTextMissing', 'groupStemHasFigure', 'optionsWithFigure', 'textComplete', 'extractionFlags']
with open(os.path.join(OUT, 'dataset.csv'), 'w', newline='') as fh:
    cw = csv.DictWriter(fh, fieldnames=CSV_COLS, extrasaction='ignore'); cw.writeheader(); cw.writerows(rows)
json.dump(papers, open(os.path.join(OUT, 'papers.json'), 'w'), indent=1)

PIDS = [p['paperId'] for p in papers]
N = len(PIDS)
by_paper = defaultdict(list)
for r in rows:
    by_paper[r['paperId']].append(r)
TOPICS = sorted({r['topic'] for r in rows if r['topic']})

def topic_marks(pid):
    m = Counter()
    for r in by_paper[pid]:
        if r['topic']:
            m[r['topic']] += r['marks']
    return m

M = np.array([[topic_marks(pid)[t] for t in TOPICS] for pid in PIDS])  # papers x topics (labelled marks)

w('# MAD1 Quiz 1: predictive MVP report')
w('')
w('> Generated by `scripts/pyq/predict/mvp.py`. Offline only, nothing ingested. Topic labels are **MODEL-proposed** '
  '(keyword heuristic, `keyword-heuristic-v1`) against the **unapproved week-level draft catalog**, not human-approved. '
  'Third-party answers are unofficial and unverified. Read every number below with that in mind.')
w('')
w(f'## 1. Dataset\n')
w(f'- Papers: **{N}** ({sum(p["holdout"] for p in papers)} tagged holdout-2026). Leaf questions: **{len(rows)}**.')
w(f'- Topic labels used at confidence >= `{args.min_confidence}`; below that, or none proposed, the topic is **missing** (not guessed).')
w('')
w('| Paper | Version | Term | Qs | Marks | Labelled marks | Coverage | Stem image-only | Any figure | Holdout |')
w('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |')
coverage = {}
for p in papers:
    rs = by_paper[p['paperId']]
    tot = sum(r['marks'] for r in rs); lab = sum(r['marks'] for r in rs if r['topic'])
    coverage[p['paperId']] = lab / tot if tot else 0
    w(f"| {p['examDate']} | v{p['version']} | {p['term']} | {len(rs)} | {tot:g} | {lab:g} | {coverage[p['paperId']]:.0%} | "
      f"{sum(r['stemTextMissing'] for r in rs)} | {sum(not r['textComplete'] for r in rs)} | {'yes' if p['holdout'] else ''} |")
bad_totals = [p for p in papers if abs(sum(r['marks'] for r in by_paper[p['paperId']]) - p['totalMarks']) > 1e-6]
w('')
if bad_totals:
    w(f"**Warning:** leaf marks do not sum to paper total for: {', '.join(p['paperId'] for p in bad_totals)}.")
w(f"Overall labelled-marks coverage: **{M.sum() / sum(r['marks'] for r in rows):.0%}**. "
  f"Missing-topic questions: {sum(1 for r in rows if not r['topic'])}; "
  f"stem image-only (text missing): {sum(r['stemTextMissing'] for r in rows)}; questions touching any figure: {sum(not r['textComplete'] for r in rows)}.")
w('')

# ── 2. analyse ─────────────────────────────────────────────────────────────────────────────────
def ewma(x, half_life=2.0):
    """exponentially weighted mean over rows (oldest first)."""
    if len(x) == 0:
        return None
    wts = 0.5 ** (np.arange(len(x))[::-1] / half_life)
    return float((wts[:, None] * x).sum(0) / wts.sum()) if x.ndim == 1 else (wts[:, None] * x).sum(0) / wts.sum()

analysis = {'papers': N, 'topics': {}}
ew = ewma(M)
conf_tab = defaultdict(Counter)
for r in rows:
    if r['topicModel']:
        conf_tab[r['topicModel']][r['topicConfidence']] += 1
for j, t in enumerate(TOPICS):
    col = M[:, j]
    seen = np.nonzero(col > 0)[0]
    analysis['topics'][t] = dict(
        name=TOPIC_NAME.get(t, t), papersAppeared=int((col > 0).sum()), appearanceRate=float((col > 0).mean()),
        totalMarks=float(col.sum()), meanMarksPerPaper=float(col.mean()),
        meanMarksWhenPresent=float(col[col > 0].mean()) if (col > 0).any() else 0.0,
        shareOfLabelledMarks=float(col.sum() / M.sum()), stdMarks=float(col.std(ddof=1)) if N > 1 else 0.0,
        lastSeen=papers[seen[-1]]['examDate'] if len(seen) else None,
        papersSinceLastSeen=int(N - 1 - seen[-1]) if len(seen) else None,
        ewmaMarks=float(ew[j]), questions=int(sum(1 for r in rows if r['topic'] == t)),
        labelConfidence=dict(conf_tab[t]),
    )
type_marks = Counter((r['type'], r['marks']) for r in rows)
analysis['questionTypeMarks'] = {f'{k[0]}:{k[1]:g}': v for k, v in sorted(type_marks.items())}
analysis['coverageByPaper'] = coverage
json.dump(analysis, open(os.path.join(OUT, 'analysis.json'), 'w'), indent=1)

w('## 2. Topic frequency, marks, recency, coverage\n')
w('Marks are of **labelled** questions only (unlabelled marks are missing, not redistributed).\n')
w('| Topic | Papers (of %d) | Total marks | Mean / paper | Mean when present | Share | EWMA (hl=2) | Last seen | Label conf. h/m/l |' % N)
w('| --- | --- | --- | --- | --- | --- | --- | --- | --- |')
for t, a in sorted(analysis['topics'].items(), key=lambda kv: -kv[1]['totalMarks']):
    lc = a['labelConfidence']
    w(f"| `{t}` {a['name']} | {a['papersAppeared']} | {a['totalMarks']:g} | {a['meanMarksPerPaper']:.1f} | {a['meanMarksWhenPresent']:.1f} | "
      f"{a['shareOfLabelledMarks']:.0%} | {a['ewmaMarks']:.1f} | {a['lastSeen']} | {lc.get('high', 0)}/{lc.get('medium', 0)}/{lc.get('low', 0)} |")
w('')
w('Per-paper labelled marks by topic (rows oldest first):\n')
w('| Paper | ' + ' | '.join(t[:3] for t in TOPICS) + ' | Unlabelled |')
w('| --- | ' + ' | '.join('---' for _ in TOPICS) + ' | --- |')
for i, pid in enumerate(PIDS):
    unl = sum(r['marks'] for r in by_paper[pid] if not r['topic'])
    w(f"| {papers[i]['examDate']} | " + ' | '.join(f'{v:g}' for v in M[i]) + f' | {unl:g} |')
w('')
w('Question type x marks (all papers): ' + ', '.join(f'{k} = {v}' for k, v in analysis['questionTypeMarks'].items()) + '\n')

# ── 3. backtest ────────────────────────────────────────────────────────────────────────────────
TERMS = ['jan', 'may', 'sep']

def features(hist, term):
    """per-topic features from the history matrix (papers x topics, oldest first) for a paper of `term`."""
    n = len(hist)
    pres = (hist > 0).astype(float)
    last_idx = np.array([np.nonzero(pres[:, j])[0][-1] if pres[:, j].any() else -1 for j in range(hist.shape[1])])
    since = np.where(last_idx >= 0, n - 1 - last_idx, n)
    X = np.column_stack([
        pres.mean(0), hist.mean(0) / 10, hist[-1] / 10, ewma(hist) / 10, ewma(pres),
        np.minimum(since, 5) / 5,
        *[np.full(hist.shape[1], float(term == tm)) for tm in TERMS],
    ])
    return X

def train_set(idx_list):
    """stacked (paper, topic) rows: features from strictly-earlier papers within idx_list."""
    Xs, ya, ym = [], [], []
    for k in range(1, len(idx_list)):
        hist = M[idx_list[:k]]
        tgt = idx_list[k]
        Xs.append(features(hist, papers[tgt]['term'])); ya.append(M[tgt] > 0); ym.append(M[tgt])
    return np.vstack(Xs), np.concatenate(ya).astype(int), np.concatenate(ym)

results = defaultdict(lambda: defaultdict(list))  # method -> metric -> list
per_paper = []
pooled = defaultdict(lambda: {'p': [], 'y': [], 'm': [], 'ym': []})
for ti in range(N):
    test = papers[ti]
    train_idx = [i for i in range(ti) if papers[i]['sortDate'] < test['sortDate'] and not (test['holdout'] and papers[i]['holdout'])]
    if len(train_idx) < args.min_train:
        continue
    hist = M[train_idx]
    y_app = (M[ti] > 0).astype(int); y_m = M[ti]
    preds = {
        'frequency': ((hist > 0).mean(0), hist.mean(0)),
        'recency_ewma': (ewma((hist > 0).astype(float)), ewma(hist)),
        'last_paper': ((hist[-1] > 0).astype(float), hist[-1]),
    }
    if len(train_idx) >= 2:
        Xtr, yatr, ymtr = train_set(train_idx)
        Xte = features(hist, test['term'])
        if len(set(yatr)) > 1:
            lr = LogisticRegression(C=1.0, max_iter=2000).fit(Xtr, yatr)
            p_lr = lr.predict_proba(Xte)[:, 1]
        else:
            p_lr = np.full(len(TOPICS), float(yatr[0]))
        rg = Ridge(alpha=1.0).fit(Xtr, ymtr)
        preds['logreg+ridge'] = (np.clip(p_lr, 1e-3, 1 - 1e-3), np.clip(rg.predict(Xte), 0, None))
    rec = dict(paper=test['examDate'], trainPapers=len(train_idx), holdout=test['holdout'], methods={})
    for name, (p, mk) in preds.items():
        p = np.clip(p, 1e-3, 1 - 1e-3)
        mae = float(np.abs(mk - y_m).mean())
        rho = spearmanr(mk, y_m).statistic if np.std(mk) > 0 and np.std(y_m) > 0 else float('nan')
        top2_pred = set(np.argsort(-mk)[:2]); top2_true = set(np.argsort(-y_m)[:2])
        brier = float(np.mean((p - y_app) ** 2))
        m = dict(brier=brier, maeMarks=mae, spearman=float(rho), top2Overlap=len(top2_pred & top2_true) / 2)
        rec['methods'][name] = m
        for k, v in m.items():
            results[name][k].append(v)
        pooled[name]['p'] += list(p); pooled[name]['y'] += list(y_app); pooled[name]['m'] += list(mk); pooled[name]['ym'] += list(y_m)
    per_paper.append(rec)

summary = {}
for name, mets in results.items():
    pl = pooled[name]
    summary[name] = {k: float(np.nanmean(v)) for k, v in mets.items()}
    summary[name]['nTestPapers'] = len(mets['brier'])
    summary[name]['pooledAUC'] = float(roc_auc_score(pl['y'], pl['p'])) if len(set(pl['y'])) > 1 else None
    summary[name]['pooledPositiveRate'] = float(np.mean(pl['y']))
json.dump(dict(summary=summary, perPaper=per_paper), open(os.path.join(OUT, 'backtest.json'), 'w'), indent=1)

n_rows_final = (N - 1) * len(TOPICS)
w('## 3. Chronological backtest\n')
w(f'Rolling origin: each test paper is predicted from strictly earlier papers only (min {args.min_train}); when the test paper is a 2026 paper, '
  'no 2026 paper is in training (holdout-2026). Unit = (paper, topic). Metrics averaged over test papers.\n')
w('| Method | Test papers | Brier (appear) ↓ | Pooled AUC ↑ | Marks MAE ↓ | Spearman (topic marks) ↑ | Top-2 overlap ↑ |')
w('| --- | --- | --- | --- | --- | --- | --- |')
for name, s in sorted(summary.items(), key=lambda kv: kv[1]['maeMarks']):
    auc = f"{s['pooledAUC']:.2f}" if s['pooledAUC'] is not None else 'n/a'
    w(f"| {name} | {s['nTestPapers']} | {s['brier']:.3f} | {auc} | {s['maeMarks']:.2f} | {s['spearman']:.2f} | {s['top2Overlap']:.2f} |")
pos_rate = summary['frequency']['pooledPositiveRate']
w('')
w(f'Base rate of a topic appearing in a test paper: **{pos_rate:.0%}**. ')
w(f'Model-training size at the final fit: {n_rows_final} (paper, topic) rows from {N} papers x {len(TOPICS)} topics. '
  '**Random Forest was not fitted**: with this few rows and only 6 to 9 features, a forest cannot be validated meaningfully and '
  'would mostly memorise; Logistic Regression and Ridge (both L2-regularised) are the ceiling of justified complexity here.\n')
w('Per test paper (marks MAE):\n')
w('| Test paper | Train papers | ' + ' | '.join(sorted(summary)) + ' |')
w('| --- | --- | ' + ' | '.join('---' for _ in summary) + ' |')
for rec in per_paper:
    w(f"| {rec['paper']}{' (holdout)' if rec['holdout'] else ''} | {rec['trainPapers']} | " +
      ' | '.join(f"{rec['methods'][m]['maeMarks']:.2f}" if m in rec['methods'] else '-' for m in sorted(summary)) + ' |')
w('')
best = min(summary, key=lambda k: summary[k]['maeMarks'])
w(f'Lowest backtest marks MAE: **{best}**. Differences between methods are small relative to the number of test papers; treat the ranking as weak evidence.\n')

# ── 4. predict next paper ──────────────────────────────────────────────────────────────────────
last = papers[-1]
nxt_term = {'jan': 'may', 'may': 'sep', 'sep': 'jan'}[last['term']]
all_idx = list(range(N))
Xtr, yatr, ymtr = train_set(all_idx)
Xn = features(M, nxt_term)
lr = LogisticRegression(C=1.0, max_iter=2000).fit(Xtr, yatr) if len(set(yatr)) > 1 else None
p_lr = lr.predict_proba(Xn)[:, 1] if lr else np.full(len(TOPICS), float(yatr[0]))
m_rg = np.clip(Ridge(alpha=1.0).fit(Xtr, ymtr).predict(Xn), 0, None)
p_freq, m_freq = (M > 0).mean(0), M.mean(0)
p_rec, m_rec = ewma((M > 0).astype(float)), ewma(M)
p_ens = (p_freq + p_rec + p_lr) / 3
m_ens = (m_freq + m_rec + m_rg) / 3

# Monte Carlo marks distribution: appearance ~ Bernoulli(p_ens); marks | present ~ recency-weighted empirical of past present-marks.
S = 20000
sims = np.zeros((S, len(TOPICS)))
wts_all = 0.5 ** (np.arange(N)[::-1] / 2.0)
for j in range(len(TOPICS)):
    present = np.nonzero(M[:, j] > 0)[0]
    if len(present) == 0:
        continue
    vals, wv = M[present, j], wts_all[present] / wts_all[present].sum()
    draws = RNG.choice(vals, size=S, p=wv) * (RNG.random(S) < p_ens[j])
    sims[:, j] = draws
pct = np.percentile(sims, [10, 50, 90], axis=0)
order = np.argsort(-m_ens)
pred = []
for rank, j in enumerate(order, 1):
    t = TOPICS[j]
    pred.append(dict(rank=rank, topic=t, name=TOPIC_NAME.get(t, t), pAppear=float(p_ens[j]), pAppearLR=float(p_lr[j]),
                     expectedMarks=float(m_ens[j]), expectedMarksFreq=float(m_freq[j]), expectedMarksEWMA=float(m_rec[j]),
                     expectedMarksRidge=float(m_rg[j]), p10=float(pct[0, j]), p50=float(pct[1, j]), p90=float(pct[2, j]),
                     pAtLeast5=float((sims[:, j] >= 5).mean()), pAtLeast10=float((sims[:, j] >= 10).mean())))
json.dump(dict(nextTerm=nxt_term, trainedOn=PIDS, predictions=pred), open(os.path.join(OUT, 'prediction.json'), 'w'), indent=1)
with open(os.path.join(OUT, 'prediction.csv'), 'w', newline='') as fh:
    cw = csv.DictWriter(fh, fieldnames=list(pred[0])); cw.writeheader(); cw.writerows(pred)

w(f'## 4. Ranked topic prediction: next unseen Quiz 1 ({nxt_term} term in rotation after {last["examDate"]})\n')
w('Note: the latest paper in the corpus is ' + last['examDate'] + '. If a later paper has already been held but is not in the corpus, '
  'this prediction targets it; add the paper and re-run for the following one. Term features use the jan/may/sep rotation.\n')
w(f'Trained on all {N} papers (2026 included: the holdout rule applies to evaluating 2026, not to predicting beyond it). '
  'Point estimate = mean of frequency, EWMA and LogReg/Ridge. Distribution = Monte Carlo (20k draws): appearance from that probability, '
  'marks-if-present resampled from past papers with recency weights. Marks are of labelled questions; '
  f'historically about {M.sum() / sum(r["marks"] for r in rows):.0%} of paper marks were labelled, so totals do not sum to 50.\n')
w('| Rank | Topic | P(appears) | P (LogReg) | Expected marks | Freq / EWMA / Ridge | P10–P50–P90 marks | P(≥5) | P(≥10) |')
w('| --- | --- | --- | --- | --- | --- | --- | --- | --- |')
for d in pred:
    w(f"| {d['rank']} | `{d['topic']}` {d['name']} | {d['pAppear']:.0%} | {d['pAppearLR']:.0%} | **{d['expectedMarks']:.1f}** | "
      f"{d['expectedMarksFreq']:.1f} / {d['expectedMarksEWMA']:.1f} / {d['expectedMarksRidge']:.1f} | {d['p10']:g}–{d['p50']:g}–{d['p90']:g} | "
      f"{d['pAtLeast5']:.0%} | {d['pAtLeast10']:.0%} |")
w('')
tot_sim = np.minimum(sims.sum(1), 50)  # topics drawn independently; capped at the 50-mark paper
w(f'Predicted total labelled marks (independent draws per topic, capped at 50): median {np.median(tot_sim):.1f} (P10 {np.percentile(tot_sim, 10):.1f}, P90 {np.percentile(tot_sim, 90):.1f}).\n')

# ── 5. sample mock test ────────────────────────────────────────────────────────────────────────
# allocate 50 marks by predicted share; fill each topic with verbatim, text-complete past questions, most recent first.
pool = [r for r in rows if r['textComplete'] and r['topic'] and not r['stemTextMissing'] and r['nOptions'] >= 2 and r['group'] is None]
share = m_ens / m_ens.sum()
target = {TOPICS[j]: 50 * share[j] for j in range(len(TOPICS))}
chosen, got = [], Counter()
by_topic = defaultdict(list)
for r in pool:
    by_topic[r['topic']].append(r)
for t in by_topic:
    RNG.shuffle(by_topic[t])
    by_topic[t].sort(key=lambda r: r['sortDate'], reverse=True)
seen_stems = set()
progress = True
while sum(r['marks'] for r in chosen) < 50 and progress:
    progress = False
    for t in sorted(target, key=lambda t: got[t] - target[t]):
        room = 50 - sum(r['marks'] for r in chosen)
        cand = [r for r in by_topic.get(t, []) if r['marks'] <= room and r['stem'] not in seen_stems]
        if cand and got[t] < target[t]:
            r = cand[0]; chosen.append(r); got[t] += r['marks']; seen_stems.add(r['stem']); by_topic[t].remove(r); progress = True
            break
    if not progress:  # fill remaining room with any topic
        room = 50 - sum(r['marks'] for r in chosen)
        for t in sorted(target, key=lambda t: -target[t]):
            cand = [r for r in by_topic.get(t, []) if r['marks'] <= room and r['stem'] not in seen_stems]
            if cand:
                r = cand[0]; chosen.append(r); got[t] += r['marks']; seen_stems.add(r['stem']); by_topic[t].remove(r); progress = True
                break
chosen.sort(key=lambda r: (r['marks'], r['topic']))
mk = []
mk.append('# MAD1 Quiz 1: sample mock test (assembled from past papers)\n')
mk.append(f'> Practice only. Every question is copied verbatim from a past Quiz 1 paper (source shown); nothing is invented. '
          f'Topic mix follows the predicted marks share (MODEL-proposed topics, unapproved catalog). Only text-complete questions '
          f'(no figures) are used. Total: **{sum(r["marks"] for r in chosen):g} marks**, {len(chosen)} questions.\n')
mk.append('| Topic | Target marks | Assembled |\n| --- | --- | --- |')
for t in sorted(target, key=lambda t: -target[t]):
    mk.append(f'| `{t}` | {target[t]:.1f} | {got[t]:g} |')
mk.append('')
for i, r in enumerate(chosen, 1):
    mk.append(f"### Q{i}. [{r['type']}, {r['marks']:g} marks] _(source: {r['examDate']} Q{r['number']}, topic `{r['topic']}`)_\n")
    mk.append('```text\n' + r['stem'] + '\n```')
    for o in r['options']:
        mk.append(f"- **{o['key']}.** `{o['text']}`" if '\n' not in o['text'] else f"- **{o['key']}.**\n```text\n{o['text']}\n```")
    mk.append('')
mk.append('## Answer key (third-party, unofficial, unverified)\n')
for i, r in enumerate(chosen, 1):
    mk.append(f"- Q{i}: {', '.join(r['thirdPartyAnswer']) if r['thirdPartyAnswer'] else 'not available'}")
open(os.path.join(OUT, 'MOCK-TEST.md'), 'w').write('\n'.join(mk) + '\n')

w('## 5. Sample mock test\n')
w(f'`analysis/MOCK-TEST.md`: {len(chosen)} verbatim past questions, {sum(r["marks"] for r in chosen):g} marks, topic mix from section 4. '
  f'Pool: {len(pool)} text-complete, labelled, stand-alone questions.\n')
w('## 6. Limitations\n')
w(f'- {N} papers is a very small sample; backtests cover {summary["frequency"]["nTestPapers"]} test papers. No accuracy claim beyond section 3.')
w('- Topic labels are a keyword heuristic on the unapproved 12-week draft catalog (week-level only). Mislabels propagate directly into every number here.')
w('- Image-only content is not transcribed; its topic is missing where the heuristic could not label it, which biases topics that rely on code screenshots.')
w('- The July 2026 exam date is unresolved (OI-002); it sorts after March 2026 either way, so ordering is unaffected.')
open(os.path.join(OUT, 'REPORT.md'), 'w').write('\n'.join(report) + '\n')
print('\n'.join(report))
