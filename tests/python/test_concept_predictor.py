"""Tests for the EXPERIMENTAL concept layer: scripts/pyq/predict/concept_predictor.py (synthetic fixture)
and the read-only resources.v1.proposed.json (real data, skipped when absent).

  python3 -I -m unittest discover -s tests/python      (or: npm run test:python)
"""
import copy, importlib.util, json, os, re, sys, unittest

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..'))
sys.path.insert(0, os.path.join(ROOT, 'scripts', 'pyq', 'predict'))
FIXTURE = os.path.join(ROOT, 'tests', 'fixtures', 'prediction', 'baseline-synthetic')
DRAFT = os.path.join(ROOT, 'academic-data', 'MAD1', 'QUIZ_1', 'concept-map-draft')

import numpy as np  # noqa: E402
import predictor  # noqa: E402
import concept_predictor as CP  # noqa: E402

TAXONOMY = {'concepts': [
    {'id': 'c.w01.alpha', 'label': 'Alpha', 'termType': 'project', 'homeWeek': 1, 'notesPages': [1, 2]},
    {'id': 'c.w01.beta', 'label': 'Beta', 'termType': 'project', 'homeWeek': 1, 'notesPages': [3]},
    {'id': 'c.w02.gamma', 'label': 'Gamma', 'termType': 'project', 'homeWeek': 2, 'notesPages': [4]},
    {'id': 'c.w02.holdonly', 'label': 'Holdout only', 'termType': 'project', 'homeWeek': 2, 'notesPages': [5]},
], 'idAliases': {'c.old.alpha': 'c.w01.alpha'}}


def v2row(pid, q, mappings, source='MODEL'):
    return {'paperId': pid, 'question': q, 'weekMappingSource': source, 'mappings': mappings}


class ConceptPredictorTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.baseline = predictor.load_baseline(FIXTURE)
        cls.papers = [p['paperId'] for p in sorted(cls.baseline['papers'], key=lambda p: p['sortDate'])]
        cls.train = [p['paperId'] for p in cls.baseline['papers'] if not p['holdout']]
        cls.hold = [p['paperId'] for p in cls.baseline['papers'] if p['holdout']]
        v2 = []
        for pid in cls.train:
            v2.append(v2row(pid, '1', [{'week': 1, 'weight': 1, 'concepts': [{'id': 'c.old.alpha'}]}]))
            # multi-concept: week 1 half (split between alpha/beta), week 2 half (gamma)
            v2.append(v2row(pid, '2', [{'week': 1, 'weight': .5, 'concepts': [{'id': 'c.w01.alpha'}, {'id': 'c.w01.beta'}]},
                                       {'week': 2, 'weight': .5, 'concepts': [{'id': 'c.w02.gamma'}]}]))
            v2.append(v2row(pid, '3', [{'week': 2, 'weight': 1, 'concepts': [{'id': 'c.w02.gamma'}]}], source='MANUAL proposal'))
        for pid in cls.hold:  # a concept seen ONLY on holdout papers must never be forecast
            v2.append(v2row(pid, '1', [{'week': 2, 'weight': 1, 'concepts': [{'id': 'c.w02.holdonly'}]}]))
        cls.v2 = v2
        cls.batches = [{'paperId': cls.train[0], 'question': '4', 'mapped': True, 'evidenceType': 'stem-text',
                        'entries': [{'conceptId': 'c.w01.beta', 'week': 1, 'weight': .6},
                                    {'conceptId': 'c.w02.gamma', 'week': 2, 'weight': .4}]},
                       {'paperId': cls.train[0], 'question': '1', 'mapped': False, 'unmappedReason': 'unclear'}]
        cls.res = CP.predict(cls.baseline, cls.v2, cls.batches, TAXONOMY, seed=7, simulations=2000)

    def test_holdout_never_trains(self):
        m = self.res['method']
        self.assertTrue(m['holdoutExcludedFromTraining'])
        self.assertEqual(sorted(m['trainingPapers']), sorted(self.train))
        self.assertFalse(set(m['trainingPapers']) & set(self.hold))
        self.assertNotIn('c.w02.holdonly', [c['conceptId'] for c in self.res['concepts']])

    def test_no_leakage_holdout_changes_do_not_move_forecast(self):
        v2 = copy.deepcopy(self.v2)
        for r in v2:
            if r['paperId'] in self.hold:
                r['mappings'] = [{'week': 1, 'weight': 1, 'concepts': [{'id': 'c.w01.alpha'}]}]
        other = CP.predict(self.baseline, v2, self.batches, TAXONOMY, seed=7, simulations=2000)
        self.assertEqual(json.dumps(other['concepts'], sort_keys=True), json.dumps(self.res['concepts'], sort_keys=True))

    def test_chronological_backtest_folds_use_only_earlier_papers(self):
        papers, _, _ = predictor.marks_matrix(self.baseline)
        for t in range(3, len(papers)):
            idx = predictor.training_indices(papers, t)
            self.assertTrue(all(i < t for i in idx))
            if papers[t]['holdout']:
                self.assertFalse(any(papers[i]['holdout'] for i in idx))

    def test_manual_rows_excluded_and_counted(self):
        cm = CP.concept_matrix(self.baseline, self.v2, self.batches, TAXONOMY)
        self.assertEqual(cm['counts']['excludedManual'], len(self.train))
        qe = cm['questionEntries'][(self.train[1], '3')]
        self.assertEqual(qe['entries'], [])
        self.assertEqual(qe['excluded'], 'unapproved MANUAL proposal')

    def test_batch_overrides_v2_and_unmapped_batch_stays_unmapped(self):
        qe = CP.question_entries(self.v2, self.batches, TAXONOMY)
        self.assertEqual(qe[(self.train[0], '1')]['entries'], [])
        self.assertEqual(qe[(self.train[0], '4')]['tier'], 'stem-read')

    def test_multi_concept_weights_sum_to_one_and_marks_conserved(self):
        qe = CP.question_entries(self.v2, self.batches, TAXONOMY)
        for e in qe.values():
            if e['entries']:
                self.assertAlmostEqual(sum(w for _, _, w in e['entries']), 1.0, places=9)
        e = qe[(self.train[1], '2')]
        self.assertEqual(sorted((c, round(w, 6)) for c, _, w in e['entries']),
                         [('c.w01.alpha', .25), ('c.w01.beta', .25), ('c.w02.gamma', .5)])
        cm = CP.concept_matrix(self.baseline, self.v2, self.batches, TAXONOMY)
        totals = np.array([sum(float(q['marks']) for q in self.baseline['questions'] if q['paperId'] == p['paperId'])
                           for p in cm['papers']])
        np.testing.assert_allclose(cm['C'].sum(1) + cm['U'], totals)
        np.testing.assert_allclose(cm['W'].sum(1), cm['C'].sum(1))

    def test_unknown_concept_raises(self):
        bad = [v2row(self.train[0], '1', [{'week': 1, 'weight': 1, 'concepts': [{'id': 'c.w09.nope'}]}])]
        with self.assertRaises(CP.ConceptError) as cm:
            CP.question_entries(bad, [], TAXONOMY)
        self.assertEqual(cm.exception.code, 'UNKNOWN_CONCEPT')

    def test_bad_batch_weights_raise(self):
        bad = [{'paperId': self.train[0], 'question': '4', 'mapped': True,
                'entries': [{'conceptId': 'c.w01.beta', 'week': 1, 'weight': .7}]}]
        with self.assertRaises(CP.ConceptError) as cm:
            CP.question_entries([], bad, TAXONOMY)
        self.assertEqual(cm.exception.code, 'BAD_WEIGHTS')

    def test_unequal_totals_are_not_assumed_50(self):
        self.assertIsNone(self.res['target']['totalMarks'])
        for c in self.res['concepts']:
            self.assertNotIn('expectedMarksAtTarget', c)
        r = CP.predict(self.baseline, self.v2, self.batches, TAXONOMY, target_total=39, seed=7, simulations=2000)
        for c in r['concepts']:
            self.assertAlmostEqual(c['expectedMarksAtTarget'], c['expectedShareOfPaper'] * 39, delta=0.01)

    def test_argument_validation(self):
        for kw in ({'target_total': 0}, {'target_total': 500}, {'simulations': 10}, {'min_tier': 'gold'}):
            with self.assertRaises(CP.ConceptError):
                CP.predict(self.baseline, self.v2, self.batches, TAXONOMY, **{'seed': 7, 'simulations': 2000, **kw})

    def test_uncertain_predictions_are_flagged(self):
        for c in self.res['concepts']:
            self.assertEqual(c['reviewStatus'], 'PROPOSED')
            self.assertTrue(c['range']['approximate'])
            self.assertLessEqual(c['range']['p10'], c['range']['p50'])
            self.assertLessEqual(c['range']['p50'], c['range']['p90'])
            self.assertTrue(0 <= c['pAppear'] <= 1)
            if c['evidenceTiers'] == ['keyword'] or c['trainingPapersWithConcept'] < 2:
                self.assertTrue(c['weakEvidence'])

    def test_min_tier_drops_keyword_evidence(self):
        r = CP.predict(self.baseline, self.v2, self.batches, TAXONOMY, min_tier='stem-read', seed=7, simulations=2000)
        self.assertGreater(r['coverage']['belowMinTier'], 0)
        for c in r['concepts']:
            self.assertNotIn('keyword', c['evidenceTiers'])

    def test_deterministic_for_seed(self):
        again = CP.predict(self.baseline, self.v2, self.batches, TAXONOMY, seed=7, simulations=2000)
        self.assertEqual(json.dumps(again, sort_keys=True), json.dumps(self.res, sort_keys=True))


RES = os.path.join(DRAFT, 'resources.v1.proposed.json')


@unittest.skipUnless(os.path.exists(RES), 'real resources file not present')
class ResourcesV1Test(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        with open(RES) as fh:
            cls.res = json.load(fh)
        with open(os.path.join(DRAFT, 'taxonomy.v3.draft.json')) as fh:
            cls.tax = json.load(fh)
        spec = importlib.util.spec_from_file_location('resources_v1_ro', os.path.join(DRAFT, 'resources_v1.py'))
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)  # import only (main() is guarded); parse_playlist reads, never writes
        cls.url, cls.entries = mod.parse_playlist()

    def test_covers_every_taxonomy_concept(self):
        self.assertEqual({c['conceptId'] for c in self.res['concepts']}, {c['id'] for c in self.tax['concepts']})

    def test_titles_exist_in_playlist_and_nothing_invented(self):
        by_pos = {e['playlistPosition']: e['title'] for e in self.entries}
        self.assertEqual(self.res['playlist']['url'], self.url)
        for c in self.res['concepts']:
            self.assertEqual(c['reviewStatus'], 'PROPOSED')
            for v in c['videos']:
                self.assertEqual(by_pos.get(v['playlistPosition']), v['title'])
                self.assertIsNone(v['lectureNumber'])
                self.assertIsNone(v['timestamp'])
                self.assertNotIn('url', v)

    def test_notes_pages_match_taxonomy(self):
        tax = {c['id']: c for c in self.tax['concepts']}
        for c in self.res['concepts']:
            self.assertEqual(c['notes']['pages'], tax[c['conceptId']].get('notesPages', []))

    def test_no_email_like_strings(self):
        with open(RES) as fh:
            self.assertIsNone(re.search(r'\S+@\S+', fh.read()))


if __name__ == '__main__':
    unittest.main()
