/**
 * In-memory stand-in for ingestion.repository.js. persistPaper() mimics the
 * real transaction: rows are committed only if every step succeeds, and
 * the identity unique index is enforced (P2002).
 */
export function createFakeRepo({ subjects = [], assessmentTypes = [], topics = [] } = {}) {
  const state = {
    subjects: structuredClone(subjects),
    assessmentTypes: structuredClone(assessmentTypes),
    topics: structuredClone(topics),
    jobs: new Map(),
    papers: [],
    sections: [],
    questions: [],
    questionTopics: [],
  };
  const hooks = { failPersistWith: null, beforePersist: null };

  const repo = {
    state,
    hooks,

    async createJob(data) {
      state.jobs.set(data.id, { ...structuredClone(data), errors: null, summary: null, finishedAt: null });
      return { id: data.id };
    },
    async finishJob(id, data) {
      Object.assign(state.jobs.get(id), structuredClone(data));
      return { id };
    },
    async findSubjectByCode(code) {
      return state.subjects.find((subject) => subject.code === code) ?? null;
    },
    async findAssessmentType(subjectId, code) {
      return state.assessmentTypes.find((type) => type.subjectId === subjectId && type.code === code) ?? null;
    },
    async listTopics(subjectId) {
      return state.topics.filter((topic) => topic.subjectId === subjectId);
    },
    async findPaperByIdentity({ assessmentTypeId, academicYear, term, variant }) {
      const paper = state.papers.find(
        (p) => p.assessmentTypeId === assessmentTypeId && p.academicYear === academicYear && p.term === term && p.variant === variant,
      );
      return paper ? { id: paper.id, contentFingerprint: paper.contentFingerprint } : null;
    },
    async findPaperIdsByFingerprint(fingerprint) {
      return state.papers.filter((p) => p.contentFingerprint === fingerprint).map((p) => p.id);
    },
    async findExistingContentHashes(hashes) {
      const wanted = new Set(hashes);
      return new Set(state.questions.map((q) => q.contentHash).filter((hash) => wanted.has(hash)));
    },
    async loadPaperSnapshot(paperId) {
      const paper = state.papers.find((p) => p.id === paperId);
      if (!paper) return null;
      const slugOf = (topicId) => state.topics.find((topic) => topic.id === topicId).slug;
      return {
        examDate: paper.examDate,
        examDatePrecision: paper.examDatePrecision,
        title: paper.title ?? null,
        durationMinutes: paper.durationMinutes ?? null,
        instructions: paper.instructions ?? null,
        metadata: paper.metadata ?? null,
        sections: state.sections
          .filter((s) => s.paperId === paperId)
          .sort((a, b) => a.position - b.position)
          .map((s) => ({ label: s.label, title: s.title ?? null, instructions: s.instructions ?? null })),
        questions: state.questions
          .filter((q) => q.paperId === paperId)
          .sort((a, b) => a.position - b.position)
          .map((q) => ({
            number: q.number,
            explanation: q.explanation ?? null,
            difficulty: q.difficulty ?? null,
            metadata: q.metadata ?? null,
            topics: state.questionTopics
              .filter((link) => link.questionId === q.id)
              .map((link) => ({ weight: link.weight, source: link.source, topic: { slug: slugOf(link.topicId) } })),
          })),
      };
    },
    async persistPaper({ paper, sections, questionLevels, topics, job }) {
      if (hooks.beforePersist) await hooks.beforePersist();
      if (hooks.failPersistWith) throw hooks.failPersistWith;
      const clash = await repo.findPaperByIdentity(paper);
      if (clash) {
        // Same shape Prisma 6.19.3 produces for the identity index (captured from PostgreSQL).
        throw Object.assign(new Error('Unique constraint failed on the fields: (...)'), {
          name: 'PrismaClientKnownRequestError',
          code: 'P2002',
          meta: { modelName: 'QuestionPaper', target: ['assessment_type_id', 'academic_year', 'term', 'variant'] },
        });
      }
      // all-or-nothing commit
      state.papers.push(structuredClone(paper));
      state.sections.push(...structuredClone(sections));
      for (const level of questionLevels) state.questions.push(...structuredClone(level));
      state.questionTopics.push(...structuredClone(topics));
      Object.assign(state.jobs.get(job.id), structuredClone(job.data));
    },
    async getJob(id, { includePayload = false } = {}) {
      const job = state.jobs.get(id);
      if (!job) return null;
      const paper = state.papers.find((p) => p.ingestionJobId === id);
      const { rawPayload, ...rest } = structuredClone(job);
      return { ...rest, ...(includePayload && { rawPayload }), paper: paper ? { id: paper.id } : null };
    },
  };
  return repo;
}

export const IDS = {
  subject: '01900000-0000-7000-8000-000000000001',
  quiz: '01900000-0000-7000-8000-000000000002',
  normalization: '01900000-0000-7000-8000-000000000010',
  normalForms: '01900000-0000-7000-8000-000000000011',
  fds: '01900000-0000-7000-8000-000000000012',
  keys: '01900000-0000-7000-8000-000000000013',
  sql: '01900000-0000-7000-8000-000000000014',
  legacy: '01900000-0000-7000-8000-000000000015',
};

export function seededRepo() {
  return createFakeRepo({
    subjects: [{ id: IDS.subject, code: 'DBMS' }],
    assessmentTypes: [{ id: IDS.quiz, subjectId: IDS.subject, code: 'QUIZ_1' }],
    topics: [
      { id: IDS.normalization, subjectId: IDS.subject, slug: 'normalization', parentId: null, isActive: true },
      { id: IDS.normalForms, subjectId: IDS.subject, slug: 'normal-forms', parentId: IDS.normalization, isActive: true },
      { id: IDS.fds, subjectId: IDS.subject, slug: 'functional-dependencies', parentId: IDS.normalization, isActive: true },
      { id: IDS.keys, subjectId: IDS.subject, slug: 'keys', parentId: null, isActive: true },
      { id: IDS.sql, subjectId: IDS.subject, slug: 'sql', parentId: null, isActive: true },
      { id: IDS.legacy, subjectId: IDS.subject, slug: 'legacy-topic', parentId: null, isActive: false },
    ],
  });
}

/** A fresh, valid upload (10 marks: section A 4 + section B best-1-of-2 6). */
export function validPaper() {
  return {
    schemaVersion: 1,
    subjectCode: 'DBMS',
    assessmentCode: 'QUIZ_1',
    paper: { academicYear: '2025-26', examDate: '2025-09-15', title: 'Quiz 1', totalMarks: 10, durationMinutes: 30 },
    source: { filename: 'quiz1.json' },
    sections: [
      {
        label: 'A',
        questions: [
          {
            number: '1',
            type: 'MCQ',
            stem: 'Which normal form removes partial dependencies?',
            marks: 2,
            options: [
              { key: 'A', text: '1NF' },
              { key: 'B', text: '2NF' },
              { key: 'C', text: '3NF' },
            ],
            answer: { keys: ['B'] },
            topics: ['normal-forms'],
          },
          { number: '2', type: 'TRUE_FALSE', stem: 'Every candidate key is a super key.', marks: 2, answer: { value: true }, topics: ['keys'] },
        ],
      },
      {
        label: 'B',
        requiredAttempts: 1,
        questions: [
          {
            number: '3',
            type: 'DESCRIPTIVE',
            stem: 'Consider R(A, B, C, D) with FDs A → B and B → C.',
            marks: 6,
            subQuestions: [
              {
                number: '3(a)',
                type: 'DESCRIPTIVE',
                stem: 'Find all candidate keys.',
                marks: 3,
                topics: [
                  { slug: 'keys', weight: 0.5 },
                  { slug: 'functional-dependencies', weight: 0.5 },
                ],
              },
              { number: '3(b)', type: 'DESCRIPTIVE', stem: 'Decompose R into 3NF.', marks: 3, topics: ['normal-forms'] },
            ],
          },
          { number: '4', type: 'DESCRIPTIVE', stem: 'Write an SQL query for the top salary.', marks: 6, topics: ['sql'] },
        ],
      },
    ],
  };
}

export const silentLogger = { info() {}, warn() {}, error() {}, debug() {} };
export const FIXED_NOW = () => new Date('2026-12-12T00:00:00Z');
