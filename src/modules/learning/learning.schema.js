import { z } from 'zod';

// Opaque learner id chosen by the client. Letters, digits, '_' and '-' only: no emails or names with spaces.
export const learnerParamsSchema = z.object({ learnerId: z.string().regex(/^[A-Za-z0-9_-]{3,64}$/, 'learnerId must be 3-64 of [A-Za-z0-9_-]') });
export const conceptParamsSchema = z.object({ conceptId: z.string().regex(/^c\.[a-z0-9.-]{1,80}$/, 'malformed concept id') });

export const conceptPredictionQuerySchema = z
  .object({
    // Optional total for the target paper; historical totals vary (50/45/39), so none is assumed.
    targetTotal: z.coerce.number().positive().max(200).optional(),
    minTier: z.enum(['keyword', 'figure-ocr', 'stem-read', 'reviewed']).default('keyword'),
    seed: z.coerce.number().int().min(0).max(2 ** 31 - 1).default(7),
  })
  .strict();

const attemptSchema = z
  .object({
    questionId: z.string().min(3).max(120),
    awardedMarks: z.number().min(0).max(100).optional(),
    correct: z.boolean().optional(),
  })
  .strict()
  .refine((a) => (a.awardedMarks === undefined) !== (a.correct === undefined), 'give exactly one of awardedMarks or correct');

export const attemptsBodySchema = z
  .object({ attempts: z.array(attemptSchema).min(1).max(200) })
  .strict()
  .refine((b) => new Set(b.attempts.map((a) => a.questionId)).size === b.attempts.length, 'duplicate questionId in one submission');

export const reassessmentBodySchema = z
  .object({ conceptId: conceptParamsSchema.shape.conceptId, attempts: z.array(attemptSchema).min(1).max(20) })
  .strict();

// Explicit lifecycle action: start a new reassessment for a concept (refused while one is pending).
export const newReassessmentBodySchema = z
  .object({ conceptId: conceptParamsSchema.shape.conceptId, includeHoldout: z.boolean().default(false) })
  .strict();

export const practiceQuerySchema = z
  .object({
    conceptId: conceptParamsSchema.shape.conceptId.optional(),
    ladderSize: z.coerce.number().int().min(1).max(20).default(6),
    includeHoldout: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
  })
  .strict();

// A practice item that was NOT taken from a past paper. Strict: past-paper fields (paperId, questionNumber) are rejected.
export const generatedItemSchema = z
  .object({
    source: z.enum(['AI_GENERATED', 'AUTHORED']),
    generator: z.string().min(1).max(120),
    conceptId: conceptParamsSchema.shape.conceptId,
    type: z.enum(['MCQ', 'MSQ']),
    stem: z.string().min(10).max(2000),
    options: z
      .array(z.object({ id: z.string().regex(/^[A-Za-z0-9]{1,4}$/), text: z.string().min(1).max(500) }).strict())
      .min(2)
      .max(6),
    answer: z.array(z.string()).min(1).max(6),
    explanation: z.string().max(2000).optional(),
    grounding: z
      .object({
        notesPages: z.array(z.number().int().positive()).min(1).max(20),
        resourceTitles: z.array(z.string().max(300)).max(10).optional(),
      })
      .strict(),
  })
  .strict();

export const generatedBodySchema = z.object({ item: generatedItemSchema }).strict();
