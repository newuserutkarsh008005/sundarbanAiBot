import { forEachNode } from '../domain/tree.js';
import { fingerprintText, hundredthsToDecimal, thousandthsToDecimal } from '../domain/normalize.js';

/**
 * Stage 3 — pure rules over the normalized tree (no database). All marks are
 * integer hundredths (tolerance 1 = 0.01) and weights integer thousandths
 * (tolerance 1 = 0.001). Normalizes `requiredAttempts` N = M to null in place.
 *
 * @returns {{ computedTotalMarks: number }} hundredths
 */

const OBJECTIVE_TYPES = new Set(['MCQ', 'MSQ', 'NAT', 'TRUE_FALSE', 'FILL_IN_BLANK', 'MATCH']);
const MARKS_TOLERANCE = 1;
const WEIGHT_TOLERANCE = 1;

export function validateRules(tree, collector, { today = new Date() } = {}) {
  validateQuestions(tree, collector);
  const computedTotalMarks = validateSections(tree, collector);
  validatePaper(tree, collector, computedTotalMarks, today);
  return { computedTotalMarks };
}

function validateQuestions(tree, collector) {
  const numbers = new Map();

  forEachNode(tree, (node) => {
    const questionNumber = node.number;
    const key = fingerprintText(node.number);
    if (numbers.has(key)) {
      collector.error('DUPLICATE_QUESTION_NUMBER', [...node.path, 'number'], `Question number "${node.number}" appears more than once`, {
        questionNumber,
      });
    }
    numbers.set(key, true);

    if (node.negativeMarks > node.marks) {
      collector.warning(
        'NEGATIVE_MARKS_EXCEED_MARKS',
        [...node.path, 'negativeMarks'],
        `Negative marks (${hundredthsToDecimal(node.negativeMarks)}) exceed the question's marks (${hundredthsToDecimal(node.marks)})`,
        { questionNumber },
      );
    }

    if (node.isContainer) {
      const sum = node.children.reduce((total, child) => total + child.marks, 0);
      if (Math.abs(sum - node.marks) > MARKS_TOLERANCE) {
        collector.error(
          'CHILD_MARKS_MISMATCH',
          [...node.path, 'marks'],
          `Question ${node.number} has marks ${hundredthsToDecimal(node.marks)} but its sub-questions sum to ${hundredthsToDecimal(sum)}`,
          { questionNumber, details: { declared: hundredthsToDecimal(node.marks), computed: hundredthsToDecimal(sum) } },
        );
      }
      return;
    }

    if (node.answer === null && OBJECTIVE_TYPES.has(node.type)) {
      collector.warning('MISSING_ANSWER', [...node.path, 'answer'], `${node.type} question ${node.number} has no answer key`, {
        questionNumber,
      });
    }

    validateTopicWeights(node, collector);
  });
}

function validateTopicWeights(node, collector) {
  const questionNumber = node.number;
  const { topics } = node;

  if (topics.length === 0) {
    collector.warning('UNMAPPED_QUESTION', node.path, `Question ${node.number} is not mapped to any topic`, { questionNumber });
    return;
  }

  const seen = new Set();
  for (const ref of topics) {
    if (seen.has(ref.slug)) {
      collector.error('DUPLICATE_TOPIC', ref.path, `Topic "${ref.slug}" is listed more than once`, { questionNumber });
    }
    seen.add(ref.slug);
  }

  if (topics.length === 1) {
    const [only] = topics;
    if (only.weight !== null && only.weight !== 1000) {
      collector.error(
        'SINGLE_TOPIC_WEIGHT_NOT_ONE',
        [...only.path, 'weight'],
        `A single topic always has weight 1; got ${thousandthsToDecimal(only.weight)}`,
        { questionNumber },
      );
    }
    return;
  }

  const missing = topics.filter((ref) => ref.weight === null);
  for (const ref of missing) {
    collector.error('MISSING_TOPIC_WEIGHT', ref.path, `Question ${node.number} has several topics, so each needs an explicit weight`, {
      questionNumber,
    });
  }
  if (missing.length > 0) return;

  const sum = topics.reduce((total, ref) => total + ref.weight, 0);
  if (Math.abs(sum - 1000) > WEIGHT_TOLERANCE) {
    collector.error(
      'TOPIC_WEIGHTS_SUM',
      [...node.path, 'topics'],
      `Topic weights for question ${node.number} sum to ${thousandthsToDecimal(sum)}; they must sum to 1 (±0.001)`,
      { questionNumber, details: { sum: thousandthsToDecimal(sum) } },
    );
  }
}

/** @returns {number} maximum attainable paper marks in hundredths */
function validateSections(tree, collector) {
  const labels = new Map();
  let total = 0;

  for (const section of tree.sections) {
    if (!section.implicit) {
      const key = section.label.toLowerCase();
      if (labels.has(key)) {
        collector.error('DUPLICATE_SECTION_LABEL', [...section.path, 'label'], `Section label "${section.label}" is used more than once`);
      }
      labels.set(key, true);
    }

    const marks = section.questions.map((question) => question.marks);
    const available = marks.length;
    let required = section.requiredAttempts;

    if (required !== null) {
      if (required > available) {
        collector.error(
          'INVALID_REQUIRED_ATTEMPTS',
          [...section.path, 'requiredAttempts'],
          `Section ${section.label} asks for ${required} attempts but has only ${available} questions`,
          { details: { requiredAttempts: required, questionCount: available } },
        );
        required = null;
      } else if (required === available) {
        collector.warning(
          'REQUIRED_ATTEMPTS_NORMALIZED',
          [...section.path, 'requiredAttempts'],
          `Section ${section.label}: attempting ${required} of ${available} means "attempt all"; stored as attempt-all`,
        );
        section.requiredAttempts = null;
        required = null;
      } else if (new Set(marks).size > 1) {
        collector.warning(
          'UNEQUAL_CHOICE_MARKS',
          [...section.path, 'questions'],
          `Section ${section.label} offers a choice between questions with different marks; its maximum uses the highest ${required}`,
        );
      }
    }

    const sectionMax =
      required === null
        ? marks.reduce((sum, value) => sum + value, 0)
        : [...marks].sort((a, b) => b - a).slice(0, required).reduce((sum, value) => sum + value, 0);
    total += sectionMax;
  }
  return total;
}

function validatePaper(tree, collector, computedTotalMarks, today) {
  const { paper } = tree;

  if (Math.abs(computedTotalMarks - paper.totalMarks) > MARKS_TOLERANCE) {
    collector.error(
      'TOTAL_MARKS_MISMATCH',
      'paper.totalMarks',
      `Declared total ${hundredthsToDecimal(paper.totalMarks)} does not match the paper's maximum attainable marks ${hundredthsToDecimal(computedTotalMarks)}`,
      { details: { declared: hundredthsToDecimal(paper.totalMarks), computed: hundredthsToDecimal(computedTotalMarks) } },
    );
  }

  const startOfToday = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate());
  if (paper.examDate.getTime() > startOfToday) {
    collector.error('EXAM_DATE_IN_FUTURE', 'paper.examDate', `Exam date ${paper.examDateIso} is in the future; historical papers must be dated in the past`);
  }

  const firstYear = Number(paper.academicYear.slice(0, 4));
  const lastYear = paper.academicYear.length === 4 ? firstYear : firstYear + 1;
  const examYear = paper.examDate.getUTCFullYear();
  if (examYear < firstYear || examYear > lastYear) {
    collector.warning(
      'EXAM_DATE_OUTSIDE_ACADEMIC_YEAR',
      'paper.examDate',
      `Exam date ${paper.examDateIso} is outside academic year ${paper.academicYear}`,
    );
  }
}
