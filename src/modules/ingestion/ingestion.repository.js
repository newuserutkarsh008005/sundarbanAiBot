/**
 * Every Prisma query used by ingestion. Tests replace this with an in-memory fake.
 * The only multi-row write is persistPaper(), a single interactive transaction.
 */

const TRANSACTION_OPTIONS = { timeout: 30_000, maxWait: 10_000 };

export function createIngestionRepository(prisma) {
  return {
    createJob(data) {
      return prisma.ingestionJob.create({ data, select: { id: true } });
    },

    finishJob(id, data) {
      return prisma.ingestionJob.update({ where: { id }, data, select: { id: true } });
    },

    findSubjectByCode(code) {
      return prisma.subject.findUnique({ where: { code }, select: { id: true, code: true } });
    },

    findAssessmentType(subjectId, code) {
      return prisma.assessmentType.findUnique({
        where: { subjectId_code: { subjectId, code } },
        select: { id: true, code: true },
      });
    },

    listTopics(subjectId) {
      return prisma.syllabusTopic.findMany({
        where: { subjectId },
        select: { id: true, slug: true, parentId: true, isActive: true },
      });
    },

    findPaperByIdentity({ assessmentTypeId, academicYear, term, variant }) {
      return prisma.questionPaper.findUnique({
        where: { assessmentTypeId_academicYear_term_variant: { assessmentTypeId, academicYear, term, variant } },
        select: { id: true, contentFingerprint: true },
      });
    },

    async findPaperIdsByFingerprint(contentFingerprint) {
      const papers = await prisma.questionPaper.findMany({
        where: { contentFingerprint },
        select: { id: true },
        orderBy: { examDate: 'asc' },
        take: 20,
      });
      return papers.map((paper) => paper.id);
    },

    async findExistingContentHashes(hashes) {
      if (hashes.length === 0) return new Set();
      const rows = await prisma.question.findMany({
        where: { contentHash: { in: hashes } },
        select: { contentHash: true },
        distinct: ['contentHash'],
      });
      return new Set(rows.map((row) => row.contentHash));
    },

    loadPaperSnapshot(paperId) {
      return prisma.questionPaper.findUnique({
        where: { id: paperId },
        select: {
          examDate: true,
          examDatePrecision: true,
          title: true,
          durationMinutes: true,
          instructions: true,
          metadata: true,
          sections: { orderBy: { position: 'asc' }, select: { label: true, title: true, instructions: true } },
          questions: {
            orderBy: { position: 'asc' },
            select: {
              number: true,
              explanation: true,
              difficulty: true,
              metadata: true,
              topics: { select: { weight: true, source: true, topic: { select: { slug: true } } } },
            },
          },
        },
      });
    },

    /** All paper rows + the job's SUCCEEDED update, atomically. */
    async persistPaper({ paper, sections, questionLevels, topics, job }) {
      await prisma.$transaction(async (tx) => {
        await tx.questionPaper.create({ data: paper, select: { id: true } });
        if (sections.length > 0) await tx.paperSection.createMany({ data: sections });
        for (const level of questionLevels) {
          await tx.question.createMany({ data: level }); // parents before children
        }
        if (topics.length > 0) await tx.questionTopic.createMany({ data: topics });
        // Run deferred constraint triggers (questions_same_section_as_parent_trg) NOW,
        // as raw SQL: a violation then surfaces here as P2010 with meta.code = SQLSTATE,
        // instead of at COMMIT where Prisma reports no SQLSTATE. Affects this
        // transaction only; the trigger stays deferrable for other writers.
        await tx.$executeRaw`SET CONSTRAINTS ALL IMMEDIATE`;
        await tx.ingestionJob.update({ where: { id: job.id }, data: job.data, select: { id: true } });
      }, TRANSACTION_OPTIONS);
    },

    getJob(id, { includePayload = false } = {}) {
      return prisma.ingestionJob.findUnique({
        where: { id },
        select: {
          id: true,
          status: true,
          requestId: true,
          sourceFilename: true,
          errors: true,
          summary: true,
          startedAt: true,
          finishedAt: true,
          rawPayload: includePayload,
          paper: { select: { id: true } },
        },
      });
    },
  };
}
