import { z } from 'zod';
import { parseExamDate } from '../domain/normalize.js';

/**
 * Stage 1 — upload contract (schemaVersion 1). Checks shape, lengths and
 * decimal precision so the database never rejects a value for format reasons.
 * Type-specific options/answers are validated in type-specific.js.
 */

export const QUESTION_TYPES = ['MCQ', 'MSQ', 'NAT', 'DESCRIPTIVE', 'TRUE_FALSE', 'FILL_IN_BLANK', 'MATCH', 'OTHER'];

export const LIMITS = Object.freeze({
  maxDepth: 3,
  maxQuestionRows: 500,
  maxSections: 50,
  maxQuestionsPerSection: 200,
  maxSubQuestions: 50,
  maxTopicsPerQuestion: 10,
  maxMetadataBytes: 16_384,
  maxTextLength: 20_000,
});

const marks = z.number().min(0).max(9999.99).multipleOf(0.01); // DECIMAL(6,2)
const longText = z.string().trim().max(LIMITS.maxTextLength);
const code = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z0-9_]{1,32}$/, 'must be 1-32 letters, digits or underscores');
const slug = z.string().trim().toLowerCase().min(1).max(100);
const weight = z.number().gt(0).lte(1).multipleOf(0.001); // DECIMAL(4,3)
// Who made a topic mapping (maps to the existing TopicMappingSource enum; no migration).
// SOURCE_FILE = stated by the source document (default), MODEL = proposed by a model,
// MANUAL = approved by a human reviewer.
export const TOPIC_MAPPING_SOURCES = ['SOURCE_FILE', 'MODEL', 'MANUAL'];
const topicRef = z.union([
  slug,
  z.strictObject({ slug, weight: weight.optional(), source: z.enum(TOPIC_MAPPING_SOURCES).optional() }),
]);
const metadata = z
  .record(z.string(), z.unknown())
  .refine(
    (value) => Buffer.byteLength(JSON.stringify(value)) <= LIMITS.maxMetadataBytes,
    `metadata must be at most ${LIMITS.maxMetadataBytes} bytes`,
  );

const academicYear = z
  .string()
  .regex(/^\d{4}(-\d{2})?$/, 'must be "YYYY" or "YYYY-YY"')
  .refine(
    (value) => value.length === 4 || Number(value.slice(5)) === (Number(value.slice(0, 4)) + 1) % 100,
    'the second year must follow the first, e.g. "2025-26"',
  );

const examDate = z
  .string()
  .refine((value) => parseExamDate(value) !== null, 'must be a real date as "YYYY-MM-DD", "YYYY-MM" or "YYYY"');

export const QuestionSchema = z.strictObject({
  number: z.string().trim().min(1).max(20),
  type: z.enum(QUESTION_TYPES),
  stem: z.string().trim().min(1).max(LIMITS.maxTextLength),
  marks,
  negativeMarks: marks.optional(),
  options: z.unknown().optional(),
  answer: z.unknown().optional(),
  explanation: longText.optional(),
  difficulty: z.enum(['EASY', 'MEDIUM', 'HARD']).optional(),
  topics: z.array(topicRef).min(1).max(LIMITS.maxTopicsPerQuestion).optional(),
  metadata: metadata.optional(),
  get subQuestions() {
    return z.array(QuestionSchema).min(1).max(LIMITS.maxSubQuestions).optional();
  },
});

const SectionSchema = z.strictObject({
  label: z.string().trim().min(1).max(20),
  title: z.string().trim().max(200).optional(),
  instructions: longText.optional(),
  requiredAttempts: z.number().int().min(1).optional(),
  questions: z.array(QuestionSchema).min(1).max(LIMITS.maxQuestionsPerSection),
});

export const PaperUploadSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    subjectCode: code,
    assessmentCode: code,
    paper: z.strictObject({
      academicYear,
      term: z.string().trim().toLowerCase().min(1).max(30).default('regular'),
      variant: z.string().trim().toLowerCase().min(1).max(50).default('main'),
      examDate,
      title: z.string().trim().max(300).optional(),
      totalMarks: z.number().gt(0).max(99999.99).multipleOf(0.01), // DECIMAL(7,2)
      durationMinutes: z.number().int().min(1).max(1440).optional(),
      instructions: longText.optional(),
      metadata: metadata.optional(),
    }),
    source: z.strictObject({ filename: z.string().trim().max(255).optional() }).optional(),
    sections: z.array(SectionSchema).min(1).max(LIMITS.maxSections).optional(),
    questions: z.array(QuestionSchema).min(1).max(LIMITS.maxQuestionRows).optional(),
  })
  .superRefine((value, ctx) => {
    if ((value.sections === undefined) === (value.questions === undefined)) {
      ctx.addIssue({ code: 'custom', path: [], message: 'provide exactly one of "sections" or "questions"' });
    }
  });
