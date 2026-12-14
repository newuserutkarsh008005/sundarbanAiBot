"""Unit tests for scripts/pyq/predict/predictor.py and mock_test.py on the synthetic fixture.

  python3 -m unittest discover -s tests/python -v      (or: npm run test:python)
"""
import copy, hashlib, io, json, os, shutil, sys, tempfile, unittest
from contextlib import redirect_stderr, redirect_stdout

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..'))
sys.path.insert(0, os.path.join(ROOT, 'scripts', 'pyq', 'predict'))
FIXTURE = os.path.join(ROOT, 'tests', 'fixtures', 'prediction', 'baseline-synthetic')

import numpy as np  # noqa: E402
import predictor  # noqa: E402
import mock_test  # noqa: E402
import verify_baseline  # noqa: E402

REAL = os.path.join(ROOT, 'academic-data', 'MAD1', 'QUIZ_1')
REAL_BASELINE = os.path.join(REAL, 'baseline', 'v1')


class PredictorTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.baseline = predictor.load_baseline(FIXTURE)
        cls.result = predictor.predict(cls.baseline, seed=7, simulations=5000)

    # ── baseline loading ──
    def test_paper_totals_preserved_including_45_and_39(self):
        totals = [p['totalMarks'] for p in self.result['baseline']['paperTotals']]
        self.assertEqual(totals, [50] * 6 + [45, 39])
        self.assertEqual([p['holdout'] for p in self.result['baseline']['paperTotals']][-2:], [True, True])

    def test_missing_baseline(self):
        with self.assertRaises(predictor.PredictorError) as cm:
            predictor.load_baseline(os.path.join(FIXTURE, 'nope'))
        self.assertEqual(cm.exception.code, 'BASELINE_NOT_FOUND')

    def test_tampered_baseline_is_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            for f in os.listdir(FIXTURE):
                shutil.copy(os.path.join(FIXTURE, f), tmp)
            path = os.path.join(tmp, 'baseline.json')
            os.chmod(path, 0o644)
            with open(path, 'a') as fh:
                fh.write(' ')
            with self.assertRaises(predictor.PredictorError) as cm:
                predictor.load_baseline(tmp)
            self.assertEqual(cm.exception.code, 'BASELINE_INTEGRITY')

    # ── prediction output ──
    def test_benchmark_is_recency_ewma_and_values_match_formula(self):
        self.assertEqual(self.result['method']['benchmark'], 'recency_ewma')
        papers, topics, M = predictor.marks_matrix(self.baseline)
        w = 0.5 ** (np.arange(len(papers))[::-1] / 2.0)
        for p in self.result['predictions']:
            j = topics.index(p['topic'])
            self.assertAlmostEqual(p['expectedMarks'], float((w * M[:, j]).sum() / w.sum()), places=3)
            self.assertAlmostEqual(p['pAppear'], float((w * (M[:, j] > 0)).sum() / w.sum()), places=3)

    def test_ranges_ordered_probabilities_bounded_shares_sum_to_one(self):
        for p in self.result['predictions']:
            self.assertLessEqual(p['range']['p10'], p['range']['p50'])
            self.assertLessEqual(p['range']['p50'], p['range']['p90'])
            for k in ('pAppear', 'expectedShare', 'pAtLeast5', 'pAtLeast10'):
                self.assertTrue(0 <= p[k] <= 1, k)
            self.assertGreaterEqual(p['pAtLeast5'], p['pAtLeast10'])
            self.assertIn('frequency', p['comparison'])
            self.assertIn('logisticRidge', p['comparison'])
        self.assertAlmostEqual(sum(p['expectedShare'] for p in self.result['predictions']), 1.0, places=2)
        self.assertEqual([p['rank'] for p in self.result['predictions']], list(range(1, 5)))

    def test_never_seen_topic_predicts_zero(self):
        delta = next(p for p in self.result['predictions'] if p['topic'] == 't-delta')
        self.assertEqual((delta['pAppear'], delta['expectedMarks'], delta['range']['p90']), (0.0, 0.0, 0.0))

    def test_total_capped_at_largest_paper_total(self):
        t = self.result['totalLabelledMarks']
        self.assertEqual(t['cap'], 50)
        self.assertLessEqual(t['p90'], 50)

    def test_seed_determinism(self):
        a = predictor.predict(self.baseline, seed=11, simulations=5000, include_backtest=False)
        b = predictor.predict(self.baseline, seed=11, simulations=5000, include_backtest=False)
        self.assertEqual(json.dumps(a), json.dumps(b))

    def test_target_term_rotation_and_override(self):
        t = self.result['target']
        self.assertEqual({k: t[k] for k in ('term', 'after', 'termSource')},
                         {'term': 'sep', 'after': '2023-05', 'termSource': 'rotation'})
        self.assertEqual((t['totalMarks'], t['totalSource']), (None, 'unspecified'))
        self.assertIn('none is assumed', t['totalNote'])
        r = predictor.predict(self.baseline, term='jan', simulations=1000, include_backtest=False)
        self.assertEqual(r['target']['term'], 'jan')

    def test_min_confidence_filters_labels(self):
        high = predictor.predict(self.baseline, min_confidence='high', simulations=1000, include_backtest=False)
        self.assertLess(high['baseline']['labelledMarksCoverage'], self.result['baseline']['labelledMarksCoverage'])

    def test_invalid_arguments(self):
        for kw in ({'term': 'dec'}, {'min_confidence': 'none'}, {'simulations': 10}):
            with self.assertRaises(predictor.PredictorError) as cm:
                predictor.predict(self.baseline, **kw)
            self.assertEqual(cm.exception.exit_code, 5)

    def test_caveats_do_not_claim_logistic_is_better(self):
        text = ' '.join(self.result['caveats'])
        self.assertIn('not claimed to be better', text)
        self.assertIn('MODEL', text)

    def test_output_is_strict_json(self):
        json.loads(json.dumps(self.result, allow_nan=False))

    # ── backtest leakage rules ──
    def test_training_uses_only_earlier_papers_and_no_holdout_for_holdout(self):
        papers, _, _ = predictor.marks_matrix(self.baseline)
        for ti, test in enumerate(papers):
            for i in predictor.training_indices(papers, ti):
                self.assertLess(papers[i]['sortDate'], test['sortDate'])
                if test['holdout']:
                    self.assertFalse(papers[i]['holdout'])
        last = len(papers) - 1
        self.assertEqual(len(predictor.training_indices(papers, last)), 6)  # the other 2026-style holdout is excluded

    def test_backtest_reports_benchmark_and_comparisons(self):
        bt = self.result['backtest']
        self.assertEqual(bt['benchmark'], 'recency_ewma')
        self.assertEqual(bt['testPapers'], 5)  # 8 papers, min 3 training papers
        self.assertTrue({'recency_ewma', 'frequency', 'logistic_ridge'} <= set(bt['methods']))

    def test_cli_success_and_error_codes(self):
        out = io.StringIO()
        with redirect_stdout(out):
            self.assertEqual(predictor.main(['--baseline', FIXTURE, '--simulations', '1000', '--no-backtest']), 0)
        self.assertEqual(json.loads(out.getvalue())['baseline']['id'], 'synthetic-baseline-v1')
        err = io.StringIO()
        with redirect_stderr(err):
            self.assertEqual(predictor.main(['--baseline', os.path.join(FIXTURE, 'nope')]), 3)
        self.assertEqual(json.loads(err.getvalue())['error']['code'], 'BASELINE_NOT_FOUND')
        err = io.StringIO()
        with redirect_stderr(err), self.assertRaises(SystemExit) as cm:
            predictor.main(['--baseline', FIXTURE, '--min-confidence', 'bogus'])
        self.assertEqual(cm.exception.code, 5)
        self.assertEqual(json.loads(err.getvalue())['error']['code'], 'INVALID_ARGUMENT')


class MockTestCompatibilityTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.prediction = predictor.predict(predictor.load_baseline(FIXTURE), simulations=1000, include_backtest=False)
        cls.questions = mock_test.load_questions(FIXTURE, cls.prediction)

    def test_mock_built_from_prediction_output(self):
        mock = mock_test.build_mock(self.prediction, self.questions, total=50, seed=7)
        self.assertLessEqual(mock['totalAssembled'], 50)
        self.assertGreater(mock['totalAssembled'], 40)
        self.assertEqual(mock['baseline']['sha256'], self.prediction['baseline']['sha256'])
        self.assertEqual({a['topic'] for a in mock['allocation']}, {p['topic'] for p in self.prediction['predictions']})
        stems = [q['stem'] for q in mock['questions']]
        self.assertEqual(len(stems), len(set(stems)))
        by_stem = {q['stem']: q for q in self.questions}
        for q in mock['questions']:
            src = by_stem[q['stem']]
            self.assertTrue(src['textComplete'])
            self.assertEqual(src['topicModel'], q['topic'])
        md = mock_test.to_markdown(mock)
        self.assertIsInstance(md, str)
        self.assertIn(mock['questions'][0]['stem'], md)

    def test_mock_respects_total_and_is_deterministic(self):
        a = mock_test.build_mock(self.prediction, self.questions, total=20, seed=3)
        b = mock_test.build_mock(self.prediction, self.questions, total=20, seed=3)
        self.assertLessEqual(a['totalAssembled'], 20)
        self.assertEqual(a, b)

    def test_mock_rejects_prediction_from_other_baseline(self):
        other = copy.deepcopy(self.prediction)
        other['baseline']['sha256'] = 'f' * 64
        with self.assertRaises(mock_test.MockTestError):
            mock_test.load_questions(FIXTURE, other)

    def test_mock_cli_refuses_to_overwrite(self):
        with tempfile.TemporaryDirectory() as tmp:
            pred = os.path.join(tmp, 'pred.json')
            with open(pred, 'w') as fh:
                json.dump(self.prediction, fh)
            out = os.path.join(tmp, 'mock.md')
            self.assertEqual(mock_test.main(['--prediction', pred, '--baseline', FIXTURE, '--format', 'md', '--out', out]), 0)
            with redirect_stderr(io.StringIO()):
                self.assertEqual(mock_test.main(['--prediction', pred, '--baseline', FIXTURE, '--out', out]), 2)



def _old_ranges(baseline, seed, nsim):
    """The pre-safeguard Monte Carlo (value draws), kept here to prove raw ranges did not change."""
    papers, topics, M = predictor.marks_matrix(baseline)
    w = 0.5 ** (np.arange(len(papers))[::-1] / 2.0)
    p_b = (w[:, None] * (M > 0)).sum(0) / w.sum()
    rng = np.random.default_rng(seed)
    sims = np.zeros((nsim, len(topics)))
    for j in range(len(topics)):
        present = np.nonzero(M[:, j] > 0)[0]
        if len(present):
            sims[:, j] = rng.choice(M[present, j], size=nsim, p=w[present] / w[present].sum()) * (rng.random(nsim) < p_b[j])
    return topics, np.percentile(sims, [10, 50, 90], axis=0)


class SafeguardTest(unittest.TestCase):
    """Safeguards 1-4 and 7 on the synthetic fixture (8 papers, totals 50x6, 45, 39)."""
    @classmethod
    def setUpClass(cls):
        cls.baseline = predictor.load_baseline(FIXTURE)
        cls.result = predictor.predict(cls.baseline, seed=7, simulations=5000)
        cls.papers, cls.topics, cls.M = predictor.marks_matrix(cls.baseline)
        cls.T = predictor.paper_totals(cls.papers)

    # 1. variable totals
    def test_share_of_paper_uses_declared_totals_not_50(self):
        self.assertEqual(list(self.T), [50.0] * 6 + [45.0, 39.0])
        w = 0.5 ** (np.arange(len(self.papers))[::-1] / 2.0)
        differs = False
        for p in self.result['predictions']:
            j = self.topics.index(p['topic'])
            share = float((w * self.M[:, j] / self.T).sum() / w.sum())
            self.assertAlmostEqual(p['expectedShareOfPaper'], share, places=3)
            differs |= abs(share - p['expectedMarks'] / 50) > 1e-3
        self.assertTrue(differs, 'share must not equal expectedMarks / 50 when totals vary')

    def test_non_positive_total_is_integrity_error(self):
        bad = copy.deepcopy(self.papers)
        bad[0]['totalMarks'] = 0
        with self.assertRaises(predictor.PredictorError) as cm:
            predictor.paper_totals(bad)
        self.assertEqual(cm.exception.code, 'BASELINE_INTEGRITY')

    def test_target_total_scales_share_and_is_validated(self):
        self.assertNotIn('expectedMarksAtTarget', self.result['predictions'][0])
        r = predictor.predict(self.baseline, simulations=1000, include_backtest=False, target_total=40)
        self.assertEqual((r['target']['totalMarks'], r['target']['totalSource'], r['target']['totalNote']),
                         (40.0, 'request', None))
        for p in r['predictions']:
            self.assertAlmostEqual(p['expectedMarksAtTarget'], p['expectedShareOfPaper'] * 40, delta=0.01)
            self.assertAlmostEqual(p['rangeAtTarget']['p90'], p['shareRange']['p90'] * 40, delta=0.01)
            self.assertTrue(p['rangeAtTarget']['approximate'])
        for bad in (0, -5, 201):
            with self.assertRaises(predictor.PredictorError) as cm:
                predictor.predict(self.baseline, simulations=1000, include_backtest=False, target_total=bad)
            self.assertEqual(cm.exception.exit_code, 5)
        with redirect_stderr(io.StringIO()):
            self.assertEqual(predictor.main(['--baseline', FIXTURE, '--no-backtest', '--simulations', '1000',
                                             '--target-total', '0']), 5)

    # 2. identical folds
    def test_every_method_scored_on_identical_folds(self):
        bt = self.result['backtest']
        self.assertTrue(bt['sameFoldsForAllMethods'])
        self.assertEqual(set(bt['methods']), {'frequency', 'recency_ewma', 'last_paper', 'recency_ewma_share',
                                              'logistic_ridge', 'recency_ewma_share_nested'})
        ids = [p['paperId'] for p in self.papers]
        for f in bt['folds']:
            ti = ids.index(f['testPaperId'])
            self.assertEqual(f['trainPaperIds'], [ids[i] for i in predictor.training_indices(self.papers, ti)])
            self.assertEqual(f['testTotalMarks'], self.T[ti])
        for m in bt['methods'].values():
            self.assertEqual(m['testPapers'], len(bt['folds']))
        for row in bt['perPaper']:
            for k in ('brier', 'maeMarks', 'maeShare'):
                self.assertEqual(set(row[k]), set(bt['methods']))

    def test_backtest_reports_per_topic_errors_and_paired_comparison(self):
        bt = self.result['backtest']
        for name, rows in bt['perTopic'].items():
            self.assertEqual([r['topic'] for r in rows], self.topics)
        self.assertEqual(len(bt['topicActuals']), len(self.topics))
        self.assertNotIn('vsBenchmark', bt['methods']['recency_ewma'])
        for name, m in bt['methods'].items():
            if name != 'recency_ewma':
                self.assertEqual(set(m['vsBenchmark']), {'brier', 'maeMarks', 'maeShare'})
                self.assertIsInstance(m['genuinelyBeatsBenchmark'], bool)
        self.assertIn('Wilcoxon', bt['beatsRule'])

    def test_paired_counts_and_no_test_when_all_tied(self):
        d = predictor._paired([0.0, 0.0, 0.0])
        self.assertEqual((d['ties'], d['wilcoxonP']), (3, None))
        d = predictor._paired([-1, -2, -3, -4, -5, -6, 1])
        self.assertEqual((d['better'], d['worse']), (6, 1))

    # 3. half-life chosen without the outer test paper
    def test_nested_half_life_never_sees_outer_test_paper(self):
        bt = self.result['backtest']
        ids = [p['paperId'] for p in self.papers]
        for f, sel in zip(bt['folds'], bt['nestedHalfLife']['perFold']):
            ti = ids.index(f['testPaperId'])
            idx = predictor.training_indices(self.papers, ti)
            base = predictor.select_half_life(self.M, self.T, self.papers, idx)
            self.assertEqual(predictor._hl(base['halfLifeAppear']), sel['halfLifeAppear'])
            self.assertEqual(predictor._hl(base['halfLifeShare']), sel['halfLifeShare'])
            noisy = self.M.copy()
            outside = [i for i in range(len(self.papers)) if i not in idx]
            noisy[outside] = np.random.default_rng(ti).integers(0, 30, size=(len(outside), self.M.shape[1]))
            self.assertEqual(predictor.select_half_life(noisy, self.T, self.papers, idx), base)

    def test_benchmark_half_life_fixed_with_provenance(self):
        m = self.result['method']
        self.assertEqual(m['halfLifePapers'], 2.0)
        self.assertIn('mvp.py', m['halfLifeProvenance'])
        self.assertIn('never re-tuned', m['halfLifeProvenance'])
        self.assertEqual(m['halfLifeSelection']['usedBy'], 'recency_ewma_share_nested')

    def test_ewma_infinite_half_life_is_plain_mean(self):
        x = self.M[:, :2]
        np.testing.assert_allclose(predictor.ewma(x, float('inf')), x.mean(0))

    # 4. ranges labelled approximate
    def test_ranges_labelled_approximate_and_uncertain(self):
        self.assertEqual(self.result['method']['rangesQuality'], 'APPROXIMATE AND UNCERTAIN')
        self.assertIn('only 8 historical papers', self.result['method']['rangesNote'])
        self.assertTrue(self.result['totalLabelledMarks']['approximate'])
        for p in self.result['predictions']:
            self.assertTrue(p['range']['approximate'])
            self.assertTrue(p['shareRange']['approximate'])
        self.assertTrue(any('APPROXIMATE AND UNCERTAIN' in c for c in self.result['caveats']))

    # 7. raw outputs unchanged
    def test_raw_ranges_identical_to_pre_safeguard_monte_carlo(self):
        topics, old = _old_ranges(self.baseline, 7, 5000)
        for p in self.result['predictions']:
            j = topics.index(p['topic'])
            self.assertEqual([p['range'][k] for k in ('p10', 'p50', 'p90')], [round(float(v), 4) for v in old[:, j]])


class MockTotalTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.prediction = predictor.predict(predictor.load_baseline(FIXTURE), simulations=1000, include_backtest=False)
        cls.questions = mock_test.load_questions(FIXTURE, cls.prediction)

    def test_resolve_total_order_request_prediction_fallback(self):
        self.assertEqual(mock_test.resolve_total(self.prediction, 30), (30.0, 'request'))
        with_total = copy.deepcopy(self.prediction)
        with_total['target']['totalMarks'] = 39.0
        self.assertEqual(mock_test.resolve_total(with_total), (39.0, 'prediction.target.totalMarks'))
        self.assertEqual(mock_test.resolve_total(self.prediction), (50.0, 'fallback'))
        for bad in (0, -1, 500):
            with self.assertRaises(mock_test.MockTestError):
                mock_test.resolve_total(self.prediction, bad)

    def test_fallback_total_is_labelled(self):
        mock = mock_test.build_mock(self.prediction, self.questions, seed=7)
        self.assertEqual(mock['totalSource'], 'fallback')
        self.assertTrue(any('fallback' in n for n in mock['notes']))
        self.assertEqual(mock_test.build_mock(self.prediction, self.questions, total=39)['totalSource'], 'request')


def _write_mini_baseline(root, totals=(50, 39), leaf_override=None):
    """A tiny baseline + source tree laid out like academic-data/<S>/<A>/{json,baseline/v1}."""
    os.makedirs(os.path.join(root, 'json'))
    bdir = os.path.join(root, 'baseline', 'v1')
    os.makedirs(bdir)
    papers, questions = [], []
    for n, total in enumerate(totals):
        date = f'2025-0{n + 1}-01'
        qs = [{'number': '1', 'marks': total - 10}, {'number': '2', 'marks': None,
              'subQuestions': [{'number': '2a', 'marks': 4}, {'number': '2b', 'marks': 6}]}]
        if leaf_override is not None and n == 0:
            qs[0]['marks'] = leaf_override
        src = {'paper': {'totalMarks': total, 'examDate': date}, 'questions': qs}
        rel = f'json/p{n}.json'
        with open(os.path.join(root, rel), 'w') as fh:
            json.dump(src, fh)
        with open(os.path.join(root, rel), 'rb') as fh:
            sha = hashlib.sha256(fh.read()).hexdigest()
        pid = f'P{n}'
        papers.append({'paperId': pid, 'examDate': date, 'sortDate': date, 'totalMarks': total,
                       'sourceFile': rel, 'sourceSha256': sha})
        questions += [{'paperId': pid, 'marks': total - 10}, {'paperId': pid, 'marks': 4}, {'paperId': pid, 'marks': 6}]
    with open(os.path.join(bdir, 'baseline.json'), 'w') as fh:
        json.dump({'id': 'mini', 'papers': papers, 'questions': questions}, fh)
    with open(os.path.join(bdir, 'baseline.json'), 'rb') as fh:
        bsha = hashlib.sha256(fh.read()).hexdigest()
    with open(os.path.join(bdir, 'MANIFEST.json'), 'w') as fh:
        json.dump({'files': {'baseline.json': bsha}}, fh)
    return bdir


class VerifyBaselineTest(unittest.TestCase):
    def test_passes_when_totals_match_sources(self):
        with tempfile.TemporaryDirectory() as tmp:
            r = verify_baseline.verify(_write_mini_baseline(tmp), expect_papers=2)
            self.assertTrue(r['ok'], r['failed'])
            self.assertEqual((r['papers'], r['totals']), (2, [50, 39]))

    def test_fails_on_wrong_count_tampered_source_or_leaf_mismatch(self):
        with tempfile.TemporaryDirectory() as tmp:
            bdir = _write_mini_baseline(tmp)
            self.assertFalse(verify_baseline.verify(bdir, expect_papers=12)['ok'])
            with open(os.path.join(tmp, 'json', 'p1.json'), 'a') as fh:
                fh.write(' ')
            names = [c['check'] for c in verify_baseline.verify(bdir)['failed']]
            self.assertEqual(names, ['P1: source sha256'])
        with tempfile.TemporaryDirectory() as tmp:
            names = [c['check'] for c in verify_baseline.verify(_write_mini_baseline(tmp, leaf_override=1))['failed']]
            self.assertIn('P0: source leaf marks == total', names)

    def test_missing_baseline_returns_none_and_exit_3(self):
        self.assertIsNone(verify_baseline.verify('/nonexistent/baseline'))
        with redirect_stderr(io.StringIO()):
            self.assertEqual(verify_baseline.main(['--baseline', '/nonexistent/baseline']), 3)


def _hash_tree(paths):
    out = {}
    for base in paths:
        for dp, _, fs in os.walk(base):
            for f in fs:
                fp = os.path.join(dp, f)
                with open(fp, 'rb') as fh:
                    out[fp] = hashlib.sha256(fh.read()).hexdigest()
    return out


@unittest.skipUnless(os.path.isfile(os.path.join(REAL_BASELINE, 'baseline.json')), 'real frozen baseline not present')
class RealDatasetSmokeTest(unittest.TestCase):
    """Safeguards 5, 6 and 8: read-only run against the real frozen 12-paper baseline. Writes nothing."""
    EXPECTED_TOTALS = [50] * 10 + [45, 39]
    BASELINE_SHA = '5bbde70d2d38ec89acffaebc8c650d5046bffbaad86adf3881f14b88a5710c3f'

    @classmethod
    def setUpClass(cls):
        cls.watched = [REAL_BASELINE, os.path.join(REAL, 'json')]
        cls.before = _hash_tree(cls.watched)
        cls.report = verify_baseline.verify(REAL_BASELINE, expect_papers=12)
        cls.result = predictor.predict(predictor.load_baseline(REAL_BASELINE), seed=7, simulations=20000)
        cls.after = _hash_tree(cls.watched)

    def test_snapshot_has_exactly_12_papers_and_totals_match_sources(self):
        self.assertTrue(self.report['ok'], self.report['failed'])
        self.assertEqual(self.report['papers'], 12)
        self.assertEqual(self.report['totals'], self.EXPECTED_TOTALS)
        for row in self.report['perPaper']:
            self.assertEqual(row['declaredTotal'], row['sourceTotal'])
            self.assertEqual(row['sourceLeafMarks'], row['sourceTotal'])

    def test_predictor_runs_on_real_data_with_variable_totals(self):
        r = self.result
        self.assertEqual(r['baseline']['sha256'], self.BASELINE_SHA)
        self.assertEqual([p['totalMarks'] for p in r['baseline']['paperTotals']], self.EXPECTED_TOTALS)
        self.assertEqual(r['backtest']['testPapers'], 9)
        self.assertTrue(r['backtest']['sameFoldsForAllMethods'])
        self.assertEqual({f['testTotalMarks'] for f in r['backtest']['folds']}, {50.0, 45.0, 39.0})
        json.loads(json.dumps(r, allow_nan=False))

    def test_raw_outputs_match_pre_safeguard_snapshot(self):
        snap = os.path.join(REAL, 'predictions', '2026-12-13_predictor-v1_before-safeguards.json')
        if not os.path.isfile(snap):
            self.skipTest('before snapshot not present')
        with open(snap) as fh:
            before = json.load(fh)
        for b, a in zip(before['predictions'], self.result['predictions']):
            for k in ('topic', 'pAppear', 'expectedMarks', 'expectedShare', 'pAtLeast5', 'pAtLeast10'):
                self.assertEqual(b[k], a[k], k)
            self.assertEqual({k: b['range'][k] for k in ('p10', 'p50', 'p90')},
                             {k: a['range'][k] for k in ('p10', 'p50', 'p90')})
        for name, m in before['backtest']['methods'].items():
            self.assertEqual(m, {k: self.result['backtest']['methods'][name][k] for k in m}, name)

    def test_read_only_no_source_or_baseline_file_changed(self):
        self.assertEqual(self.before, self.after)
        self.assertGreaterEqual(len(self.before), 15)  # 3 baseline files + 12 source papers

if __name__ == '__main__':
    unittest.main()
