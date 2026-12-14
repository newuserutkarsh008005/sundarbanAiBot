import { z } from 'zod';
import { normalizeText } from '../domain/normalize.js';

/**
 * Per-type validation and normalization of `options` and `answer` for leaf
 * questions. Answers are optional for every type (historical papers often
 * lack keys); objective types without an answer get a MISSING_ANSWER warning
 * in rules.js.
 */

const optionKey = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9]{1,3}$/, 'option keys are 1-3 letters or digits')
  .transform((key) => key.toUpperCase());
const option = z.strictObject({ key: optionKey, text: z.string().trim().min(1).max(5000) });
const optionList = z.array(option).min(2).max(26);

const OPTION_SCHEMAS = {
  MCQ: optionList,
  MSQ: optionList,
  MATCH: z.strictObject({ left: z.array(option).min(1).max(26), right: z.array(option).min(1).max(26) }),
  OTHER: z.unknown(),
};

const TYPES_WITHOUT_OPTIONS = new Set(['NAT', 'DESCRIPTIVE', 'TRUE_FALSE', 'FILL_IN_BLANK']);
const TYPES_REQUIRING_OPTIONS = new Set(['MCQ', 'MSQ', 'MATCH']);

const ANSWER_SCHEMAS = {
  MCQ: z.strictObject({ keys: z.array(optionKey).length(1, 'an MCQ answer has exactly one key') }),
  MSQ: z.strictObject({ keys: z.array(optionKey).min(1).max(26) }),
  TRUE_FALSE: z.strictObject({ value: z.boolean() }),
  NAT: z.union([
    z.strictObject({ value: z.number(), tolerance: z.number().min(0).optional() }),
    z
      .strictObject({ min: z.number(), max: z.number() })
      .refine((range) => range.min <= range.max, 'min must be less than or equal to max'),
  ]),
  FILL_IN_BLANK: z.strictObject({
    accepted: z.array(z.string().trim().min(1).max(1000)).min(1).max(50),
    caseSensitive: z.boolean().optional(),
  }),
  MATCH: z.strictObject({ pairs: z.array(z.tuple([optionKey, optionKey])).min(1).max(26) }),
  DESCRIPTIVE: z.strictObject({
    modelAnswer: z.string().trim().min(1).max(50_000),
    rubric: z.string().trim().max(50_000).optional(),
  }),
  OTHER: z.unknown(),
};

const present = (value) => value !== undefined && value !== null;

function reportZod(collector, code, error, basePath, questionNumber) {
  for (const issue of error.issues) {
    collector.error(code, [...basePath, ...issue.path], issue.message, {
      questionNumber,
      details: { zodCode: issue.code },
    });
  }
}

function findDuplicateKeys(list, basePath, collector, questionNumber) {
  const seen = new Set();
  let ok = true;
  list.forEach((entry, index) => {
    if (seen.has(entry.key)) {
      collector.error('DUPLICATE_OPTION_KEY', [...basePath, index, 'key'], `Option key "${entry.key}" is used more than once`, {
        questionNumber,
      });
      ok = false;
    }
    seen.add(entry.key);
  });
  return ok;
}

const normalizeOptionList = (list) => list.map((entry) => ({ key: entry.key, text: normalizeText(entry.text) }));

/**
 * @returns {{ options: unknown|null, answer: unknown|null }} normalized values
 */
export function validateTypeSpecific(question, path, collector, questionNumber) {
  const { type } = question;
  let options = null;
  let optionsValid = true;

  // ── options ──
  if (present(question.options)) {
    if (TYPES_WITHOUT_OPTIONS.has(type)) {
      collector.error('INVALID_OPTIONS_FOR_TYPE', [...path, 'options'], `${type} questions do not take options`, { questionNumber });
      optionsValid = false;
    } else {
      const parsed = OPTION_SCHEMAS[type].safeParse(question.options);
      if (!parsed.success) {
        reportZod(collector, 'INVALID_OPTIONS_FOR_TYPE', parsed.error, [...path, 'options'], questionNumber);
        optionsValid = false;
      } else if (type === 'MCQ' || type === 'MSQ') {
        optionsValid = findDuplicateKeys(parsed.data, [...path, 'options'], collector, questionNumber);
        options = normalizeOptionList(parsed.data);
      } else if (type === 'MATCH') {
        const leftOk = findDuplicateKeys(parsed.data.left, [...path, 'options', 'left'], collector, questionNumber);
        const rightOk = findDuplicateKeys(parsed.data.right, [...path, 'options', 'right'], collector, questionNumber);
        optionsValid = leftOk && rightOk;
        options = { left: normalizeOptionList(parsed.data.left), right: normalizeOptionList(parsed.data.right) };
      } else {
        options = parsed.data; // OTHER: stored as given
      }
    }
  } else if (TYPES_REQUIRING_OPTIONS.has(type)) {
    collector.error('INVALID_OPTIONS_FOR_TYPE', [...path, 'options'], `${type} questions require options`, { questionNumber });
    optionsValid = false;
  }

  // ── answer ──
  if (!present(question.answer)) return { options, answer: null };

  const parsedAnswer = ANSWER_SCHEMAS[type].safeParse(question.answer);
  if (!parsedAnswer.success) {
    reportZod(collector, 'INVALID_ANSWER_FOR_TYPE', parsedAnswer.error, [...path, 'answer'], questionNumber);
    return { options, answer: null };
  }
  const answer = parsedAnswer.data;
  const answerPath = [...path, 'answer'];

  if (type === 'MCQ' || type === 'MSQ') {
    if (new Set(answer.keys).size !== answer.keys.length) {
      collector.error('INVALID_ANSWER_FOR_TYPE', [...answerPath, 'keys'], 'Answer keys must be unique', { questionNumber });
    }
    if (optionsValid && options) {
      const keys = new Set(options.map((entry) => entry.key));
      answer.keys.forEach((key, index) => {
        if (!keys.has(key)) {
          collector.error('ANSWER_KEY_NOT_IN_OPTIONS', [...answerPath, 'keys', index], `Answer key "${key}" is not one of the options`, {
            questionNumber,
          });
        }
      });
    }
    return { options, answer: { keys: answer.keys } };
  }

  if (type === 'MATCH') {
    const lefts = answer.pairs.map((pair) => pair[0]);
    const rights = answer.pairs.map((pair) => pair[1]);
    if (new Set(lefts).size !== lefts.length || new Set(rights).size !== rights.length) {
      collector.error('INVALID_ANSWER_FOR_TYPE', [...answerPath, 'pairs'], 'Each left and right key may be matched only once', {
        questionNumber,
      });
    }
    if (optionsValid && options) {
      const leftKeys = new Set(options.left.map((entry) => entry.key));
      const rightKeys = new Set(options.right.map((entry) => entry.key));
      answer.pairs.forEach(([left, right], index) => {
        if (!leftKeys.has(left) || !rightKeys.has(right)) {
          collector.error('ANSWER_KEY_NOT_IN_OPTIONS', [...answerPath, 'pairs', index], `Pair ["${left}", "${right}"] uses a key that is not in the options`, {
            questionNumber,
          });
        }
      });
    }
    return { options, answer: { pairs: answer.pairs } };
  }

  if (type === 'FILL_IN_BLANK') {
    return { options, answer: { ...answer, accepted: answer.accepted.map(normalizeText) } };
  }
  if (type === 'DESCRIPTIVE') {
    return {
      options,
      answer: {
        modelAnswer: normalizeText(answer.modelAnswer),
        ...(answer.rubric !== undefined && { rubric: normalizeText(answer.rubric) }),
      },
    };
  }
  return { options, answer };
}
