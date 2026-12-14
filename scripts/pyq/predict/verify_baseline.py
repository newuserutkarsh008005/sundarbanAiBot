#!/usr/bin/env python3
"""
Read-only integrity check of a frozen prediction baseline against its source records. Writes nothing.

  python3 -I scripts/pyq/predict/verify_baseline.py --baseline academic-data/MAD1/QUIZ_1/baseline/v1 \
          [--source-root academic-data/MAD1/QUIZ_1] [--expect-papers 12]

Checks:
  * MANIFEST.json hashes of baseline.json and questions.jsonl;
  * the baseline holds exactly --expect-papers papers (if given), with unique ids;
  * per paper: the source JSON exists, its sha256 equals sourceSha256, its paper.totalMarks equals the baseline's
    declared totalMarks, its leaf question marks sum to that total, its examDate matches, and the baseline's own
    question marks for that paper sum to the same total.
Prints one JSON report on stdout; exit 0 if every check passes, 1 otherwise, 3 if the baseline is missing.
"""
import argparse, hashlib, json, os, sys


def _sha256(path):
    with open(path, 'rb') as fh:
        return hashlib.sha256(fh.read()).hexdigest()


def _leaf_marks(questions):
    total = 0.0
    for q in questions:
        subs = q.get('subQuestions') or []
        total += _leaf_marks(subs) if subs else float(q.get('marks') or 0)
    return total


def verify(baseline_dir, source_root=None, expect_papers=None):
    source_root = source_root or os.path.dirname(os.path.dirname(os.path.abspath(baseline_dir)))
    checks, papers_out = [], []

    def check(name, ok, detail=None):
        checks.append(dict(check=name, ok=bool(ok), **({'detail': detail} if detail is not None else {})))
        return ok

    bpath, mpath, qpath = (os.path.join(baseline_dir, f) for f in ('baseline.json', 'MANIFEST.json', 'questions.jsonl'))
    if not all(os.path.isfile(p) for p in (bpath, mpath)):
        return None
    with open(mpath) as fh:
        manifest = json.load(fh)
    check('manifest:baseline.json', manifest['files'].get('baseline.json') == _sha256(bpath))
    if os.path.isfile(qpath):
        check('manifest:questions.jsonl', manifest['files'].get('questions.jsonl') == _sha256(qpath))
    with open(bpath) as fh:
        baseline = json.load(fh)
    papers = baseline['papers']
    ids = [p['paperId'] for p in papers]
    check('paperIds unique', len(ids) == len(set(ids)))
    if expect_papers is not None:
        check(f'exactly {expect_papers} papers', len(papers) == expect_papers, len(papers))
    qsum = {}
    for q in baseline['questions']:
        qsum[q['paperId']] = qsum.get(q['paperId'], 0.0) + float(q['marks'])
    for p in papers:
        pid, declared = p['paperId'], float(p['totalMarks'])
        src = os.path.join(source_root, p['sourceFile'])
        row = dict(paperId=pid, examDate=p['examDate'], declaredTotal=declared, sourceFile=p['sourceFile'])
        if not check(f'{pid}: source exists', os.path.isfile(src)):
            papers_out.append(row)
            continue
        check(f'{pid}: source sha256', _sha256(src) == p['sourceSha256'])
        with open(src) as fh:
            rec = json.load(fh)
        src_total = float(rec['paper']['totalMarks'])
        leaf = _leaf_marks(rec['questions'])
        row.update(sourceTotal=src_total, sourceLeafMarks=leaf, baselineQuestionMarks=qsum.get(pid, 0.0))
        check(f'{pid}: declared total == source total', declared == src_total, [declared, src_total])
        check(f'{pid}: source leaf marks == total', abs(leaf - src_total) < 1e-9, [leaf, src_total])
        check(f'{pid}: examDate matches source', rec['paper'].get('examDate') == p['examDate'])
        check(f'{pid}: baseline question marks == total', abs(qsum.get(pid, 0.0) - declared) < 1e-9,
              [qsum.get(pid, 0.0), declared])
        papers_out.append(row)
    ok = all(c['ok'] for c in checks)
    return dict(ok=ok, baselineId=baseline.get('id'), papers=len(papers),
                totals=[p['totalMarks'] for p in sorted(papers, key=lambda p: p.get('sortDate') or p['examDate'])],
                failed=[c for c in checks if not c['ok']], checksRun=len(checks), perPaper=papers_out)


def main(argv=None):
    ap = argparse.ArgumentParser(description='Read-only baseline integrity check.')
    ap.add_argument('--baseline', required=True)
    ap.add_argument('--source-root')
    ap.add_argument('--expect-papers', type=int)
    a = ap.parse_args(argv)
    report = verify(a.baseline, a.source_root, a.expect_papers)
    if report is None:
        sys.stderr.write(json.dumps({'error': {'code': 'BASELINE_NOT_FOUND', 'message': 'frozen baseline not found'}}) + '\n')
        return 3
    sys.stdout.write(json.dumps(report, indent=1) + '\n')
    return 0 if report['ok'] else 1


if __name__ == '__main__':
    sys.exit(main())
