#!/usr/bin/env python3
"""
Mock-test assembly from a prediction (kept separate from the predictor; no API endpoint; read-only).

Input:  the JSON printed by predictor.py (or returned by GET /api/v1/predictions/mad1/quiz-1) and the same
        frozen baseline directory (its questions.jsonl). The prediction must name that baseline (sha256 check).
Rule:   allocate --total marks by predictions[].expectedShare; fill each topic with verbatim, text-complete,
        stand-alone past questions (no figures, >= 2 options), most recent first; no repeated stems. Nothing invented.

  python3 scripts/pyq/predict/predictor.py --baseline B > pred.json
  python3 scripts/pyq/predict/mock_test.py --prediction pred.json --baseline B [--total N] [--format json|md] [--out FILE]

Total marks: --total if given, else the prediction's target.totalMarks (predictor --target-total), else 50 as an
explicit, labelled fallback (historical papers were 50, 45 and 39 marks; no total is assumed silently).

--out refuses to overwrite an existing file. Without --out the result goes to stdout.
"""
import argparse, hashlib, json, os, random, sys
from collections import Counter, defaultdict

CONF_RANK = {'none': 0, 'low': 1, 'medium': 2, 'high': 3}
FALLBACK_TOTAL = 50.0


def resolve_total(prediction, total=None):
    """(total, source): request > prediction target.totalMarks > labelled fallback of 50."""
    if total is not None:
        src = 'request'
    elif (prediction.get('target') or {}).get('totalMarks'):
        total, src = prediction['target']['totalMarks'], 'prediction.target.totalMarks'
    else:
        total, src = FALLBACK_TOTAL, 'fallback'
    total = float(total)
    if not (0 < total <= 200):
        raise MockTestError('total must be > 0 and <= 200')
    return total, src


class MockTestError(Exception):
    pass


def _sha256(path):
    with open(path, 'rb') as fh:
        return hashlib.sha256(fh.read()).hexdigest()


def load_questions(baseline_dir, prediction):
    with open(os.path.join(baseline_dir, 'MANIFEST.json')) as fh:
        manifest = json.load(fh)
    if manifest['files'].get('baseline.json') != prediction['baseline']['sha256']:
        raise MockTestError('prediction was made from a different baseline')
    qpath = os.path.join(baseline_dir, 'questions.jsonl')
    if manifest['files'].get('questions.jsonl') != _sha256(qpath):
        raise MockTestError('questions.jsonl does not match MANIFEST.json')
    with open(qpath) as fh:
        return [json.loads(line) for line in fh if line.strip()]


def eligible(q, min_confidence):
    """Stand-alone, text-complete, labelled at or above the prediction's confidence threshold."""
    return (q.get('textComplete') and not q.get('stemTextMissing') and (q.get('nOptions') or 0) >= 2
            and q.get('group') is None and q.get('topicModel')
            and CONF_RANK.get(q.get('topicConfidence') or 'none', 0) >= CONF_RANK[min_confidence])


def build_mock(prediction, questions, total=None, seed=7):
    if not prediction.get('predictions'):
        raise MockTestError('prediction has no predictions[]')
    total, total_source = resolve_total(prediction, total)
    min_conf = prediction.get('method', {}).get('minConfidence', 'low')
    target = {p['topic']: total * (p.get('expectedShare') or 0.0) for p in prediction['predictions']}
    rng = random.Random(seed)
    by_topic = defaultdict(list)
    for q in questions:
        if eligible(q, min_conf):
            by_topic[q['topicModel']].append(q)
    pool_size = sum(len(v) for v in by_topic.values())
    for t in by_topic:
        rng.shuffle(by_topic[t])
        by_topic[t].sort(key=lambda r: r['sortDate'], reverse=True)

    chosen, got, seen = [], Counter(), set()

    def take(t, room):
        cand = [r for r in by_topic.get(t, []) if r['marks'] <= room and r['stem'] not in seen]
        if not cand:
            return False
        r = cand[0]
        chosen.append(r); got[t] += r['marks']; seen.add(r['stem']); by_topic[t].remove(r)
        return True

    while True:
        room = total - sum(r['marks'] for r in chosen)
        if room <= 0:
            break
        # most under-allocated topic first; then fill any remaining room by largest target
        if not any(got[t] < target[t] and take(t, room) for t in sorted(target, key=lambda t: got[t] - target[t])):
            if not any(take(t, room) for t in sorted(target, key=lambda t: -target[t])):
                break

    chosen.sort(key=lambda r: (r['marks'], r['topicModel'], r['sortDate']))
    assembled = sum(r['marks'] for r in chosen)
    return dict(
        baseline=dict(id=prediction['baseline']['id'], sha256=prediction['baseline']['sha256']),
        target=prediction.get('target'), totalRequested=total, totalSource=total_source, totalAssembled=assembled, poolSize=pool_size, seed=seed,
        allocation=[dict(topic=t, targetMarks=round(target[t], 2), assembledMarks=got[t])
                    for t in sorted(target, key=lambda t: -target[t])],
        questions=[dict(n=i, source=dict(paperId=r['paperId'], examDate=r['examDate'], number=r['number']),
                        topic=r['topicModel'], type=r['type'], marks=r['marks'], stem=r['stem'],
                        options=[dict(key=o['key'], text=o['text']) for o in r.get('options') or []],
                        thirdPartyAnswer=r.get('thirdPartyAnswer'))
                   for i, r in enumerate(chosen, 1)],
        notes=['Practice only: every question is verbatim from a past paper; nothing is invented.',
               'Topic mix follows the prediction expectedShare (MODEL-proposed topics, unapproved catalog).',
               'Answers are third-party, unofficial and unverified.'] +
              ([f'No total was requested or predicted; used the fallback of {total:g} marks (historical papers '
                'do not share one total; pass --total to set it).'] if total_source == 'fallback' else []) +
              ([f'Only {assembled:g} of {total:g} marks could be filled from the eligible pool.'] if assembled < total else []),
    )


def to_markdown(mock):
    out = ['# MAD1 Quiz 1: mock test (assembled from past papers)\n',
           '> ' + ' '.join(mock['notes']) + f" Total: **{mock['totalAssembled']:g} marks**, {len(mock['questions'])} questions.\n",
           '| Topic | Target marks | Assembled |\n| --- | --- | --- |']
    out += [f"| `{a['topic']}` | {a['targetMarks']:.1f} | {a['assembledMarks']:g} |" for a in mock['allocation']]
    out.append('')
    for q in mock['questions']:
        s = q['source']
        out.append(f"### Q{q['n']}. [{q['type']}, {q['marks']:g} marks] _(source: {s['examDate']} Q{s['number']}, topic `{q['topic']}`)_\n")
        out.append('```text\n' + q['stem'] + '\n```')
        for o in q['options']:
            out.append(f"- **{o['key']}.** `{o['text']}`" if '\n' not in o['text'] else f"- **{o['key']}.**\n```text\n{o['text']}\n```")
        out.append('')
    out.append('## Answer key (third-party, unofficial, unverified)\n')
    out += [f"- Q{q['n']}: {', '.join(q['thirdPartyAnswer']) if q['thirdPartyAnswer'] else 'not available'}" for q in mock['questions']]
    return '\n'.join(out) + '\n'


def main(argv=None):
    ap = argparse.ArgumentParser(description='Assemble a mock test from a prediction and a frozen baseline.')
    ap.add_argument('--prediction', required=True, help='prediction JSON file, or - for stdin')
    ap.add_argument('--baseline', required=True)
    ap.add_argument('--total', type=float, default=None,
                    help='marks to assemble (default: prediction target.totalMarks, else a labelled fallback of 50)')
    ap.add_argument('--seed', type=int, default=7)
    ap.add_argument('--format', choices=['json', 'md'], default='json')
    ap.add_argument('--out')
    a = ap.parse_args(argv)
    try:
        if a.prediction == '-':
            prediction = json.load(sys.stdin)
        else:
            with open(a.prediction) as fh:
                prediction = json.load(fh)
        mock = build_mock(prediction, load_questions(a.baseline, prediction), total=a.total, seed=a.seed)
    except (MockTestError, KeyError, OSError, json.JSONDecodeError) as e:
        sys.stderr.write(f'mock_test: {type(e).__name__}: {e}\n')
        return 2
    text = to_markdown(mock) if a.format == 'md' else json.dumps(mock, ensure_ascii=False, indent=1) + '\n'
    if a.out:
        if os.path.exists(a.out):
            sys.stderr.write(f'mock_test: refusing to overwrite {a.out}\n')
            return 2
        with open(a.out, 'x') as fh:
            fh.write(text)
    else:
        sys.stdout.write(text)
    return 0


if __name__ == '__main__':
    sys.exit(main())
