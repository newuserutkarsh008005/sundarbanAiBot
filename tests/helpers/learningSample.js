/**
 * Synthetic concept-layer input for learning tests (no academic-data needed). Ids only, no question text.
 * Papers P1–P3 are training papers; H1 is a holdout paper. Per paper:
 *   #1 MCQ 2 marks (foundation) → c.w01.a      #2 MCQ 3 (core) → c.w01.a      #3 MSQ 4 (application) → c.w01.a
 *   #4 MCQ 1 → week1 c.w01.b (.5) + week2 c.w02.c (.5)   (multi-concept)
 *   #5 NAT 2 → MANUAL row (excluded)                     #6 MCQ 2 → no v2 row (unmapped)
 * P3#4 has a batch override with mapped=false; P2#2 has a stem-read batch row for c.w01.a.
 */
export function learningRaw() {
  const papers = [
    { paperId: 'P1', examDate: '2024-01-10', sortDate: '2024-01-10', holdout: false },
    { paperId: 'P2', examDate: '2024-05-10', sortDate: '2024-05-10', holdout: false },
    { paperId: 'P3', examDate: '2024-09-10', sortDate: '2024-09-10', holdout: false },
    { paperId: 'H1', examDate: '2026-01-10', sortDate: '2026-01-10', holdout: true },
  ];
  const shape = [
    ['1', 'MCQ', 2],
    ['2', 'MCQ', 3],
    ['3', 'MSQ', 4],
    ['4', 'MCQ', 1],
    ['5', 'NAT', 2],
    ['6', 'MCQ', 2],
  ];
  const questions = papers.flatMap((p) => shape.map(([number, type, marks]) => ({ paperId: p.paperId, number, type, marks })));
  const one = (id, week) => [{ week, weight: 1, concepts: [{ id }] }];
  const v2 = papers.flatMap((p) => [
    { paperId: p.paperId, question: '1', weekMappingSource: 'MODEL', mappings: one('c.old.a', 1) },
    { paperId: p.paperId, question: '2', weekMappingSource: 'MODEL', mappings: one('c.w01.a', 1) },
    { paperId: p.paperId, question: '3', weekMappingSource: 'MODEL', mappings: one('c.w01.a', 1) },
    {
      paperId: p.paperId,
      question: '4',
      weekMappingSource: 'MODEL',
      mappings: [
        { week: 1, weight: 0.5, concepts: [{ id: 'c.w01.b' }] },
        { week: 2, weight: 0.5, concepts: [{ id: 'c.w02.c' }] },
      ],
    },
    { paperId: p.paperId, question: '5', weekMappingSource: 'MANUAL proposal', mappings: one('c.w02.c', 2) },
  ]);
  // holdout-only concept: must never count towards frequency
  v2.find((r) => r.paperId === 'H1' && r.question === '4').mappings = one('c.w02.d', 2);
  const batches = [
    { paperId: 'P3', question: '4', mapped: false, unmappedReason: 'unclear' },
    { paperId: 'P2', question: '2', mapped: true, evidenceType: 'stem-text', entries: [{ conceptId: 'c.w01.a', week: 1, weight: 1 }] },
  ];
  const taxonomy = {
    idAliases: { 'c.old.a': 'c.w01.a' },
    concepts: [
      { id: 'c.w01.a', label: 'Concept A', termType: 'project', homeWeek: 1, notesPages: [1, 2], reviewStatus: 'PROPOSED' },
      { id: 'c.w01.b', label: 'Concept B', termType: 'project', homeWeek: 1, notesPages: [3], reviewStatus: 'PROPOSED' },
      { id: 'c.w02.c', label: 'Concept C', termType: 'project', homeWeek: 2, notesPages: [4], reviewStatus: 'PROPOSED' },
      { id: 'c.w02.d', label: 'Concept D', termType: 'project', homeWeek: 2, notesPages: [5], reviewStatus: 'PROPOSED' },
    ],
  };
  const resources = {
    status: 'PROPOSED',
    playlist: { url: 'https://example.invalid/playlist', entries: 2 },
    concepts: [
      {
        conceptId: 'c.w01.a',
        label: 'Concept A',
        labelSource: 'project-created label (taxonomy v3)',
        homeWeek: 1,
        notes: { file: 'week1.pdf', pages: [1, 2], pagesSource: 'taxonomy v3 (inferred)' },
        videos: [{ title: 'Video A', playlistPosition: 1, lectureNumber: null, timestamp: null, reviewStatus: 'PROPOSED' }],
        flags: [],
        reviewStatus: 'PROPOSED',
      },
    ],
  };
  return { baseline: { id: 'synthetic-learning', papers, questions }, taxonomy, v2, batches, resources };
}

export function goodItem(overrides = {}) {
  return {
    source: 'AI_GENERATED',
    generator: 'test-generator',
    conceptId: 'c.w01.a',
    type: 'MCQ',
    stem: 'Which option describes concept A correctly?',
    options: [
      { id: 'a', text: 'First' },
      { id: 'b', text: 'Second' },
      { id: 'c', text: 'Third' },
    ],
    answer: ['b'],
    explanation: 'Because of the notes.',
    grounding: { notesPages: [1], resourceTitles: ['Video A'] },
    ...overrides,
  };
}
