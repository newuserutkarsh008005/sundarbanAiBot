/**
 * Structured validation issues. Every problem found during ingestion is an
 * issue with a stable code; errors block the upload, warnings do not.
 * The full catalogue is documented in docs/data-rules.md.
 */

export const MAX_ISSUES_PER_SEVERITY = 200;

export const ISSUE_CODES = Object.freeze({
  // Stage 1 — shape
  SCHEMA_VIOLATION: 'SCHEMA_VIOLATION',
  INVALID_OPTIONS_FOR_TYPE: 'INVALID_OPTIONS_FOR_TYPE',
  INVALID_ANSWER_FOR_TYPE: 'INVALID_ANSWER_FOR_TYPE',
  DUPLICATE_OPTION_KEY: 'DUPLICATE_OPTION_KEY',
  ANSWER_KEY_NOT_IN_OPTIONS: 'ANSWER_KEY_NOT_IN_OPTIONS',
  CONTAINER_HAS_ANSWER: 'CONTAINER_HAS_ANSWER',
  CONTAINER_HAS_TOPICS: 'CONTAINER_HAS_TOPICS',
  MAX_DEPTH_EXCEEDED: 'MAX_DEPTH_EXCEEDED',
  TOO_MANY_QUESTIONS: 'TOO_MANY_QUESTIONS',
  // Stage 2 — references
  UNKNOWN_SUBJECT: 'UNKNOWN_SUBJECT',
  UNKNOWN_ASSESSMENT: 'UNKNOWN_ASSESSMENT',
  UNKNOWN_TOPIC: 'UNKNOWN_TOPIC',
  TOPIC_INACTIVE: 'TOPIC_INACTIVE',
  TOPIC_ANCESTOR_OVERLAP: 'TOPIC_ANCESTOR_OVERLAP',
  // Stage 3 — rules
  DUPLICATE_TOPIC: 'DUPLICATE_TOPIC',
  SINGLE_TOPIC_WEIGHT_NOT_ONE: 'SINGLE_TOPIC_WEIGHT_NOT_ONE',
  MISSING_TOPIC_WEIGHT: 'MISSING_TOPIC_WEIGHT',
  TOPIC_WEIGHTS_SUM: 'TOPIC_WEIGHTS_SUM',
  UNMAPPED_QUESTION: 'UNMAPPED_QUESTION',
  CHILD_MARKS_MISMATCH: 'CHILD_MARKS_MISMATCH',
  INVALID_REQUIRED_ATTEMPTS: 'INVALID_REQUIRED_ATTEMPTS',
  REQUIRED_ATTEMPTS_NORMALIZED: 'REQUIRED_ATTEMPTS_NORMALIZED',
  UNEQUAL_CHOICE_MARKS: 'UNEQUAL_CHOICE_MARKS',
  TOTAL_MARKS_MISMATCH: 'TOTAL_MARKS_MISMATCH',
  DUPLICATE_SECTION_LABEL: 'DUPLICATE_SECTION_LABEL',
  DUPLICATE_QUESTION_NUMBER: 'DUPLICATE_QUESTION_NUMBER',
  EXAM_DATE_IN_FUTURE: 'EXAM_DATE_IN_FUTURE',
  EXAM_DATE_OUTSIDE_ACADEMIC_YEAR: 'EXAM_DATE_OUTSIDE_ACADEMIC_YEAR',
  MISSING_ANSWER: 'MISSING_ANSWER',
  NEGATIVE_MARKS_EXCEED_MARKS: 'NEGATIVE_MARKS_EXCEED_MARKS',
  // Duplicate detection
  REPEATED_CONTENT: 'REPEATED_CONTENT',
  DUPLICATE_WITH_DIFFERENT_ANNOTATIONS: 'DUPLICATE_WITH_DIFFERENT_ANNOTATIONS',
  PAPER_IDENTITY_CONFLICT: 'PAPER_IDENTITY_CONFLICT',
  // Persistence
  TRANSACTION_TIMEOUT: 'TRANSACTION_TIMEOUT',
  INTEGRITY_BACKSTOP: 'INTEGRITY_BACKSTOP',
  INTERNAL_ERROR: 'INTERNAL_ERROR',
});

/** ['sections', 1, 'questions', 0, 'marks'] → "sections[1].questions[0].marks" */
export function formatPath(path) {
  return path.reduce((out, segment) => {
    if (typeof segment === 'number') return `${out}[${segment}]`;
    return out ? `${out}.${String(segment)}` : String(segment);
  }, '');
}

function buildIssue(severity, code, path, message, { questionNumber, details } = {}) {
  return {
    severity,
    code,
    path: Array.isArray(path) ? formatPath(path) : path,
    message,
    ...(questionNumber !== undefined && { questionNumber }),
    ...(details !== undefined && { details }),
  };
}

export class IssueCollector {
  constructor(limit = MAX_ISSUES_PER_SEVERITY) {
    this.limit = limit;
    this.errors = [];
    this.warnings = [];
    this.truncated = false;
  }

  #push(list, issue) {
    if (list.length >= this.limit) {
      this.truncated = true;
      return;
    }
    list.push(issue);
  }

  error(code, path, message, extra) {
    this.#push(this.errors, buildIssue('error', code, path, message, extra));
  }

  warning(code, path, message, extra) {
    this.#push(this.warnings, buildIssue('warning', code, path, message, extra));
  }

  get hasErrors() {
    return this.errors.length > 0;
  }
}
