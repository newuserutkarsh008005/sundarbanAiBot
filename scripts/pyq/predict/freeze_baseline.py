#!/usr/bin/env python3
"""
Freeze the consolidated MAD1 Quiz 1 dataset (output of mvp.py) as an immutable, versioned baseline.

    python3 scripts/pyq/predict/freeze_baseline.py [--base academic-data/MAD1/QUIZ_1] [--version v1]

Reads   <base>/analysis/{papers.json,dataset.jsonl}  and the draft catalog (topic names only).
Writes  <base>/baseline/<version>/baseline.json      papers (declared totals preserved), topics, per-question labels
        <base>/baseline/<version>/questions.jsonl    full leaf rows (verbatim text; for mock-test assembly only)
        <base>/baseline/<version>/MANIFEST.json      sha256 of the two files above + provenance
Refuses to run if the target directory already exists (a frozen baseline is never overwritten); files are made read-only.
Never touches the database.
"""
import argparse, datetime, hashlib, json, os, re, stat, sys

ap = argparse.ArgumentParser()
ap.add_argument('--base', default='academic-data/MAD1/QUIZ_1')
ap.add_argument('--catalog', default='academic-data/MAD1/catalog-draft/MAD1.catalog.draft.json')
ap.add_argument('--version', default='v1')
args = ap.parse_args()

EMAIL = re.compile(r'[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.(com|org|net|edu|in|io|ac\.in)\b|iitm\.ac\.in', re.I)
SRC = os.path.join(args.base, 'analysis')
OUT = os.path.join(args.base, 'baseline', args.version)
if os.path.exists(OUT):
    sys.exit(f'refusing: {OUT} already exists (frozen baselines are never overwritten; choose a new --version)')


def sha256_file(p):
    return hashlib.sha256(open(p, 'rb').read()).hexdigest()


papers = json.load(open(os.path.join(SRC, 'papers.json')))
rows = [json.loads(l) for l in open(os.path.join(SRC, 'dataset.jsonl')) if l.strip()]
catalog = json.load(open(args.catalog))
names = {t['slug']: t['name'] for t in catalog['topics']}

for r in rows:
    assert not EMAIL.search(json.dumps(r)), f"e-mail-like token in {r['paperId']} Q{r['number']}"

by_paper = {}
for r in rows:
    by_paper.setdefault(r['paperId'], []).append(r)

paper_out = []
for p in papers:
    rs = by_paper.get(p['paperId'], [])
    leaf = sum(r['marks'] for r in rs)
    if abs(leaf - p['totalMarks']) > 1e-6:
        sys.exit(f"refusing: leaf marks {leaf} != declared totalMarks {p['totalMarks']} for {p['paperId']}")
    src = os.path.join(args.base, p['file'])
    paper_out.append(dict(
        paperId=p['paperId'], examDate=p['examDate'], sortDate=p['sortDate'], term=p['term'],
        totalMarks=p['totalMarks'],  # declared total, preserved as-is (e.g. 45 and 39 for the 2026 papers)
        holdout=p['holdout'], sourceFile=p['file'], sourceVersion=p['version'], sourceSha256=sha256_file(src),
        questions=len(rs), labelledMarks=sum(r['marks'] for r in rs if r['topic']),
    ))

topics = sorted({r['topic'] for r in rows if r['topic']} | {r['topicModel'] for r in rows if r['topicModel']})
QFIELDS = ['paperId', 'number', 'group', 'type', 'marks', 'topic', 'topicModel', 'topicConfidence', 'topicSource',
           'textComplete', 'stemTextMissing', 'nOptions']
baseline = dict(
    schemaVersion=1,
    id=f'mad1-quiz1-baseline-{args.version}',
    subjectCode='MAD1', assessmentCode='QUIZ_1',
    frozenAt=datetime.datetime.now(datetime.timezone.utc).isoformat(timespec='seconds'),
    labelling=dict(
        source='MODEL', method='keyword-heuristic-v1', catalog='MAD1 week-level draft catalog (UNAPPROVED)',
        note='Topic labels are model-proposed, not human-approved. `topic` is null when no label was proposed.',
    ),
    topics=[dict(slug=t, name=names.get(t, t)) for t in topics],
    papers=paper_out,
    questions=[{k: r[k] for k in QFIELDS} for r in rows],
)

os.makedirs(OUT)
bpath, qpath = os.path.join(OUT, 'baseline.json'), os.path.join(OUT, 'questions.jsonl')
with open(bpath, 'w') as fh:
    json.dump(baseline, fh, indent=1, ensure_ascii=False); fh.write('\n')
with open(qpath, 'w') as fh:
    for r in rows:
        fh.write(json.dumps(r, ensure_ascii=False) + '\n')
manifest = dict(
    id=baseline['id'], frozenAt=baseline['frozenAt'],
    files={'baseline.json': sha256_file(bpath), 'questions.jsonl': sha256_file(qpath)},
    source={'papers.json': sha256_file(os.path.join(SRC, 'papers.json')),
            'dataset.jsonl': sha256_file(os.path.join(SRC, 'dataset.jsonl')), 'generator': 'scripts/pyq/predict/mvp.py'},
)
mpath = os.path.join(OUT, 'MANIFEST.json')
with open(mpath, 'w') as fh:
    json.dump(manifest, fh, indent=1); fh.write('\n')
for p in (bpath, qpath, mpath):
    os.chmod(p, stat.S_IRUSR | stat.S_IRGRP | stat.S_IROTH)

print(json.dumps(dict(out=OUT, id=baseline['id'], papers=len(paper_out), questions=len(rows),
                      totals={p['examDate']: p['totalMarks'] for p in paper_out}, files=manifest['files']), indent=1))
