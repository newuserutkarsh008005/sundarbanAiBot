import { PaperUploadSchema, LIMITS } from './paper.schema.js';
import { validateTypeSpecific } from './type-specific.js';
import { normalizeText, normalizeOptionalText, parseExamDate, toHundredths, toThousandths } from '../domain/normalize.js';

/**
 * Stage 1: limits pre-check → Zod contract → type-specific checks, producing the
 * normalized paper tree used by every later stage. Returns null when the shape
 * is invalid (later stages cannot run on an unknown shape).
 */
export function validateStructure(body, collector) {
  if (!precheckLimits(body, collector)) return null;

  const parsed = PaperUploadSchema.safeParse(body);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      collector.error('SCHEMA_VIOLATION', issue.path, issue.message, { details: { zodCode: issue.code } });
    }
    return null;
  }
  return buildTree(parsed.data, collector);
}

/**
 * Iterative depth/size guard that runs before Zod, so deeply nested or huge
 * payloads are rejected without recursive parsing.
 */
function precheckLimits(body, collector) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return true; // Zod reports the shape
  const stack = [];
  const pushQuestions = (list, path, depth) => {
    if (Array.isArray(list)) list.forEach((question, index) => stack.push({ question, path: [...path, index], depth }));
  };
  if (Array.isArray(body.sections)) {
    body.sections.forEach((section, index) => {
      if (section && typeof section === 'object') pushQuestions(section.questions, ['sections', index, 'questions'], 1);
    });
  }
  pushQuestions(body.questions, ['questions'], 1);

  let rows = 0;
  let ok = true;
  while (stack.length > 0) {
    const { question, path, depth } = stack.pop();
    rows += 1;
    if (rows > LIMITS.maxQuestionRows) {
      collector.error('TOO_MANY_QUESTIONS', '', `A paper may contain at most ${LIMITS.maxQuestionRows} questions including sub-questions`);
      return false;
    }
    if (depth > LIMITS.maxDepth) {
      collector.error('MAX_DEPTH_EXCEEDED', path, `Questions may be nested at most ${LIMITS.maxDepth} levels deep`);
      ok = false;
      continue;
    }
    if (question && typeof question === 'object') pushQuestions(question.subQuestions, [...path, 'subQuestions'], depth + 1);
  }
  return ok;
}

const present = (value) => value !== undefined && value !== null;

function buildNode(question, path, depth, collector) {
  const number = normalizeText(question.number);
  const isContainer = Array.isArray(question.subQuestions);
  const node = {
    path,
    depth,
    number,
    type: question.type,
    stem: normalizeText(question.stem),
    marks: toHundredths(question.marks),
    negativeMarks: toHundredths(question.negativeMarks ?? 0),
    explanation: normalizeOptionalText(question.explanation),
    difficulty: question.difficulty,
    metadata: question.metadata,
    isContainer,
    options: null,
    answer: null,
    topics: [],
    children: [],
  };

  if (isContainer) {
    const label = `Question ${number} has sub-questions`;
    if (present(question.options)) {
      collector.error('CONTAINER_HAS_ANSWER', [...path, 'options'], `${label}, so it cannot have options`, { questionNumber: number });
    }
    if (present(question.answer)) {
      collector.error('CONTAINER_HAS_ANSWER', [...path, 'answer'], `${label}, so it cannot have an answer`, { questionNumber: number });
    }
    if (question.topics) {
      collector.error('CONTAINER_HAS_TOPICS', [...path, 'topics'], `${label}; map topics on its sub-questions instead`, {
        questionNumber: number,
      });
    }
    node.children = question.subQuestions.map((child, index) =>
      buildNode(child, [...path, 'subQuestions', index], depth + 1, collector),
    );
    return node;
  }

  const { options, answer } = validateTypeSpecific(question, path, collector, number);
  node.options = options;
  node.answer = answer;
  node.topics = (question.topics ?? []).map((ref, index) => ({
    slug: typeof ref === 'string' ? ref : ref.slug,
    weight: typeof ref === 'string' || ref.weight === undefined ? null : toThousandths(ref.weight),
    source: typeof ref === 'string' || ref.source === undefined ? 'SOURCE_FILE' : ref.source,
    path: [...path, 'topics', index],
    topicId: null,
  }));
  return node;
}

function buildTree(data, collector) {
  const exam = parseExamDate(data.paper.examDate);
  const paper = {
    academicYear: data.paper.academicYear,
    term: data.paper.term,
    variant: data.paper.variant,
    examDate: exam.date,
    examDateIso: exam.iso,
    examDatePrecision: exam.precision,
    title: normalizeOptionalText(data.paper.title),
    totalMarks: toHundredths(data.paper.totalMarks),
    durationMinutes: data.paper.durationMinutes,
    instructions: normalizeOptionalText(data.paper.instructions),
    metadata: data.paper.metadata,
  };

  const sections = data.sections
    ? data.sections.map((section, sectionIndex) => ({
        implicit: false,
        label: normalizeText(section.label),
        title: normalizeOptionalText(section.title),
        instructions: normalizeOptionalText(section.instructions),
        requiredAttempts: section.requiredAttempts ?? null,
        path: ['sections', sectionIndex],
        questions: section.questions.map((question, index) =>
          buildNode(question, ['sections', sectionIndex, 'questions', index], 1, collector),
        ),
      }))
    : [
        {
          implicit: true,
          label: null,
          title: undefined,
          instructions: undefined,
          requiredAttempts: null,
          path: [],
          questions: data.questions.map((question, index) => buildNode(question, ['questions', index], 1, collector)),
        },
      ];

  return {
    subjectCode: data.subjectCode,
    assessmentCode: data.assessmentCode,
    sourceFilename: data.source?.filename,
    paper,
    sections,
  };
}
