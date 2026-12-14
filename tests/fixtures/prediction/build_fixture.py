#!/usr/bin/env python3
"""Builds tests/fixtures/prediction/baseline-synthetic/: an invented 8-paper baseline (no real exam content)
in the frozen-baseline format. The two most recent papers are holdout with totals 45 and 39. Deterministic."""
import hashlib, json, os, random

OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'baseline-synthetic')
TOPICS = [('t-alpha', 'Alpha topic'), ('t-beta', 'Beta topic'), ('t-gamma', 'Gamma topic'), ('t-delta', 'Delta topic')]
PAPERS = [('2021-01-10', 'jan', 50, False), ('2021-05-10', 'may', 50, False), ('2021-09-10', 'sep', 50, False),
          ('2022-01-10', 'jan', 50, False), ('2022-05-10', 'may', 50, False), ('2022-09-10', 'sep', 50, False),
          ('2023-01-15', 'jan', 45, True), ('2023-05', 'may', 39, True)]
rng = random.Random(1)
papers, questions = [], []
for k, (date, term, total, holdout) in enumerate(PAPERS):
    pid = f'SYN-{date}'
    left, n = float(total), 0
    while left > 0:
        n += 1
        m = min(left, rng.choice([1, 2, 3, 4, 5]))
        left -= m
        # alpha always present; beta most papers; gamma only recently; delta never present
        topic = 't-alpha' if n % 3 == 1 else ('t-beta' if (n % 3 == 2 and k != 2) else ('t-gamma' if k >= 4 else 't-alpha'))
        conf = ['high', 'medium', 'low'][n % 3]
        fig = n % 5 == 0
        questions.append(dict(paperId=pid, examDate=date, sortDate=date if len(date) == 10 else date + '-15', year=int(date[:4]),
                              term=term, holdout=holdout, number=str(n), group=None, type='MCQ', marks=m, topic=topic,
                              topicModel=topic, topicConfidence=conf, topicSource='MODEL', stemHasFigure=fig,
                              stemTextMissing=False, groupStemHasFigure=False, optionsWithFigure=0, nOptions=4,
                              textComplete=not fig, extractionFlags=[], thirdPartyAnswer=['A'],
                              stem=f'Synthetic question {pid} #{n}', options=[dict(key=c, text=f'option {c}') for c in 'ABCD'],
                              groupStem=None))
    papers.append(dict(paperId=pid, examDate=date, sortDate=date if len(date) == 10 else date + '-15', term=term,
                       totalMarks=total, holdout=holdout, sourceFile='synthetic', sourceVersion='v1', sourceSha256='0' * 64,
                       questions=n, labelledMarks=float(total)))
keep = ['paperId', 'number', 'group', 'type', 'marks', 'topic', 'topicModel', 'topicConfidence', 'topicSource',
        'textComplete', 'stemTextMissing', 'nOptions']
baseline = dict(schemaVersion=1, id='synthetic-baseline-v1', subjectCode='MAD1', assessmentCode='QUIZ_1',
                frozenAt='2026-01-01T00:00:00Z', labelling=dict(source='MODEL', method='synthetic', catalog='synthetic', note='test fixture'),
                topics=[dict(slug=s, name=n) for s, n in TOPICS], papers=papers,
                questions=[{k: q[k] for k in keep} for q in questions])
os.makedirs(OUT, exist_ok=True)
files = {'baseline.json': json.dumps(baseline, indent=1) + '\n',
         'questions.jsonl': ''.join(json.dumps(q) + '\n' for q in questions)}
for name, text in files.items():
    with open(os.path.join(OUT, name), 'w') as fh:
        fh.write(text)
manifest = dict(id=baseline['id'], frozenAt=baseline['frozenAt'],
                files={n: hashlib.sha256(t.encode()).hexdigest() for n, t in files.items()}, source={'generator': 'build_fixture.py'})
with open(os.path.join(OUT, 'MANIFEST.json'), 'w') as fh:
    fh.write(json.dumps(manifest, indent=1) + '\n')
print('wrote', OUT)
