/** A minimal prediction payload that satisfies predictionOutputSchema (synthetic values only). */
export function samplePrediction(overrides = {}) {
  return {
    subjectCode: 'MAD1',
    assessmentCode: 'QUIZ_1',
    baseline: {
      id: 'synthetic-baseline-v1',
      sha256: 'a'.repeat(64),
      papers: 2,
      paperTotals: [
        { paperId: 'SYN-1', examDate: '2023-01-15', term: 'jan', totalMarks: 45, holdout: true },
        { paperId: 'SYN-2', examDate: '2023-05', term: 'may', totalMarks: 39, holdout: true },
      ],
    },
    target: { term: 'sep', after: '2023-05', termSource: 'rotation', totalMarks: null, totalSource: 'unspecified' },
    method: {
      benchmark: 'recency_ewma',
      halfLifePapers: 2,
      minConfidence: 'low',
      seed: 7,
      rangesQuality: 'APPROXIMATE AND UNCERTAIN',
    },
    predictions: [
      {
        rank: 1,
        topic: 't-alpha',
        name: 'Alpha',
        pAppear: 1,
        expectedMarks: 12.5,
        expectedShare: 1,
        expectedShareOfPaper: 0.3,
        range: { p10: 8, p50: 12, p90: 17, approximate: true },
        shareRange: { p10: 0.18, p50: 0.29, p90: 0.4, approximate: true },
        pAtLeast5: 0.98,
        pAtLeast10: 0.7,
        comparison: {
          frequency: { pAppear: 1, expectedMarks: 11 },
          logisticRidge: { pAppear: 0.97, expectedMarks: 12 },
          recencyShareNested: { pAppear: 1, expectedShareOfPaper: 0.31, halfLifeAppear: null, halfLifeShare: 2 },
        },
      },
    ],
    totalLabelledMarks: { p10: 8, p50: 12, p90: 17, cap: 45, approximate: true },
    caveats: ['Synthetic sample.'],
    ...overrides,
  };
}
