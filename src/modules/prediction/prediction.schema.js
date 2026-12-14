import { z } from 'zod';

/** Query string for GET /api/v1/predictions/mad1/quiz-1. Unknown keys are rejected. */
export const predictionQuerySchema = z
  .object({
    term: z.enum(['jan', 'may', 'sep']).optional(),
    minConfidence: z.enum(['low', 'medium', 'high']).default('low'),
    seed: z.coerce.number().int().min(0).max(2 ** 31 - 1).default(7),
    // Optional total for the target paper. Historical totals vary (50/45/39), so none is assumed.
    targetTotal: z.coerce.number().positive().max(200).optional(),
  })
  .strict();

const prob = z.number().min(0).max(1);
const marks = z.number().min(0);
const methodPair = z.object({ pAppear: prob, expectedMarks: marks });
const ordered = (r) => r.p10 <= r.p50 && r.p50 <= r.p90;
// Monte Carlo ranges from ~12 papers: every range must carry the approximate label.
const approxRange = (v) => z.object({ p10: v, p50: v, p90: v, approximate: z.literal(true) }).refine(ordered, 'range must be ordered');
const halfLife = z.number().positive().nullable(); // null = plain mean (infinite half-life)

/**
 * Shape the Python predictor must return. Checked before anything reaches a client, so a
 * changed or broken script fails loudly (500) instead of serving a malformed payload.
 * Fields not listed here pass through unchanged.
 */
export const predictionOutputSchema = z
  .object({
    subjectCode: z.literal('MAD1'),
    assessmentCode: z.string(),
    baseline: z
      .object({
        id: z.string(),
        sha256: z.string().regex(/^[0-9a-f]{64}$/),
        papers: z.number().int().positive(),
        paperTotals: z
          .array(
            z.object({ paperId: z.string(), examDate: z.string(), term: z.string(), totalMarks: marks, holdout: z.boolean() }),
          )
          .min(1),
      })
      .passthrough(),
    target: z.object({ term: z.enum(['jan', 'may', 'sep']), after: z.string() }).passthrough(),
    method: z
      .object({
        benchmark: z.literal('recency_ewma'),
        seed: z.number().int(),
        minConfidence: z.string(),
        rangesQuality: z.literal('APPROXIMATE AND UNCERTAIN'),
      })
      .passthrough(),
    predictions: z
      .array(
        z
          .object({
            rank: z.number().int().positive(),
            topic: z.string(),
            name: z.string(),
            pAppear: prob,
            expectedMarks: marks,
            expectedShare: prob,
            expectedShareOfPaper: prob,
            range: approxRange(marks),
            shareRange: approxRange(prob),
            expectedMarksAtTarget: marks.optional(),
            rangeAtTarget: approxRange(marks).optional(),
            pAtLeast5: prob,
            pAtLeast10: prob,
            comparison: z.object({
              frequency: methodPair,
              logisticRidge: methodPair.optional(),
              recencyShareNested: z
                .object({ pAppear: prob, expectedShareOfPaper: prob, halfLifeAppear: halfLife, halfLifeShare: halfLife })
                .optional(),
            }),
          }),
      )
      .min(1),
    totalLabelledMarks: z.object({ p10: marks, p50: marks, p90: marks, cap: marks, approximate: z.literal(true) }).passthrough(),
    backtest: z.object({ benchmark: z.literal('recency_ewma'), methods: z.record(z.string(), z.any()) }).passthrough().optional(),
    caveats: z.array(z.string()).min(1),
  })
  .passthrough();
