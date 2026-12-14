import { canonicalJson } from './fingerprint.js';
import { forEachNode } from './tree.js';

/**
 * "Annotations" are stored values NOT covered by the content fingerprint:
 * exam date, title, duration, instructions, metadata, section labels/titles,
 * question numbers, explanations, difficulty and topic mappings.
 * On a duplicate upload they are compared with the stored paper and any
 * difference is reported as a warning (DUPLICATE_WITH_DIFFERENT_ANNOTATIONS);
 * nothing is updated. Equal fingerprints guarantee the same structure, so
 * sections and questions align by order.
 */

const orNull = (value) => (value === undefined || value === null ? null : value);
const canonicalOrNull = (value) => (value === undefined || value === null ? null : canonicalJson(value));

export function annotationsFromTree(tree) {
  const questions = [];
  forEachNode(tree, (node) => {
    questions.push({
      number: node.number,
      explanation: orNull(node.explanation),
      difficulty: orNull(node.difficulty),
      metadata: canonicalOrNull(node.metadata),
      topics: node.topics.map((ref) => `${ref.slug}:${ref.weight ?? 1000}:${ref.source ?? 'SOURCE_FILE'}`).sort(),
    });
  });

  return {
    paper: {
      examDate: tree.paper.examDateIso,
      examDatePrecision: tree.paper.examDatePrecision,
      title: orNull(tree.paper.title),
      durationMinutes: orNull(tree.paper.durationMinutes),
      instructions: orNull(tree.paper.instructions),
      metadata: canonicalOrNull(tree.paper.metadata),
    },
    sections: tree.sections
      .filter((section) => !section.implicit)
      .map((section) => ({ label: section.label, title: orNull(section.title), instructions: orNull(section.instructions) })),
    questions,
  };
}

/** @param stored result of repository.loadPaperSnapshot() */
export function annotationsFromStored(stored) {
  return {
    paper: {
      examDate: stored.examDate.toISOString().slice(0, 10),
      examDatePrecision: stored.examDatePrecision,
      title: orNull(stored.title),
      durationMinutes: orNull(stored.durationMinutes),
      instructions: orNull(stored.instructions),
      metadata: canonicalOrNull(stored.metadata),
    },
    sections: stored.sections.map((section) => ({
      label: section.label,
      title: orNull(section.title),
      instructions: orNull(section.instructions),
    })),
    questions: stored.questions.map((question) => ({
      number: question.number,
      explanation: orNull(question.explanation),
      difficulty: orNull(question.difficulty),
      metadata: canonicalOrNull(question.metadata),
      topics: question.topics
        .map((mapping) => `${mapping.topic.slug}:${Math.round(Number(String(mapping.weight)) * 1000)}:${mapping.source ?? 'SOURCE_FILE'}`)
        .sort(),
    })),
  };
}

/** @returns {Array<{ path: string, questionNumber?: string }>} at most `limit` entries */
export function diffAnnotations(incoming, stored, limit = 20) {
  const differences = [];
  const add = (entry) => {
    if (differences.length < limit) differences.push(entry);
  };
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

  for (const field of Object.keys(incoming.paper)) {
    if (!same(incoming.paper[field], stored.paper[field])) add({ path: `paper.${field}` });
  }
  incoming.sections.forEach((section, index) => {
    for (const field of Object.keys(section)) {
      if (!same(section[field], stored.sections[index]?.[field])) add({ path: `sections[${index}].${field}` });
    }
  });
  incoming.questions.forEach((question, index) => {
    for (const field of Object.keys(question)) {
      if (!same(question[field], stored.questions[index]?.[field])) {
        add({ path: `questions[${index}].${field}`, questionNumber: question.number });
      }
    }
  });
  return differences;
}
