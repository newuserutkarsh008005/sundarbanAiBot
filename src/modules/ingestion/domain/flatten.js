import { hundredthsToDecimal, thousandthsToDecimal } from './normalize.js';

/** Removes undefined values so Prisma stores NULL / column defaults. */
const compact = (object) => Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined));

/**
 * Turns the validated tree into database rows with application-generated ids.
 * Positions follow the printed order (depth-first, parent before children).
 * Questions are grouped by depth so parents are inserted before children.
 */
export function buildRows(tree, { assessmentTypeId, jobId, fingerprint, newId }) {
  const paperId = newId();
  const { paper } = tree;

  const paperRow = compact({
    id: paperId,
    assessmentTypeId,
    ingestionJobId: jobId,
    academicYear: paper.academicYear,
    term: paper.term,
    variant: paper.variant,
    examDate: paper.examDate,
    examDatePrecision: paper.examDatePrecision,
    title: paper.title,
    totalMarks: hundredthsToDecimal(paper.totalMarks),
    durationMinutes: paper.durationMinutes,
    instructions: paper.instructions,
    contentFingerprint: fingerprint,
    metadata: paper.metadata,
  });

  const sections = [];
  const levels = [];
  const topics = [];
  let position = 0;

  tree.sections.forEach((section, index) => {
    const sectionId = section.implicit ? undefined : newId();
    if (!section.implicit) {
      sections.push(
        compact({
          id: sectionId,
          paperId,
          label: section.label,
          title: section.title,
          instructions: section.instructions,
          position: index + 1,
          requiredAttempts: section.requiredAttempts ?? undefined,
        }),
      );
    }

    const visit = (node, parentId) => {
      position += 1;
      const id = newId();
      node.id = id;
      (levels[node.depth - 1] ??= []).push(
        compact({
          id,
          paperId,
          sectionId,
          parentId,
          position,
          number: node.number,
          type: node.type,
          stem: node.stem,
          marks: hundredthsToDecimal(node.marks),
          negativeMarks: hundredthsToDecimal(node.negativeMarks),
          options: node.options ?? undefined,
          answer: node.answer ?? undefined,
          explanation: node.explanation,
          difficulty: node.difficulty,
          contentHash: node.contentHash,
          metadata: node.metadata,
        }),
      );
      for (const ref of node.topics) {
        topics.push({ questionId: id, topicId: ref.topicId, weight: thousandthsToDecimal(ref.weight ?? 1000), source: ref.source ?? 'SOURCE_FILE' });
      }
      node.children.forEach((child) => visit(child, id));
    };

    section.questions.forEach((question) => visit(question, undefined));
  });

  return { paper: paperRow, sections, questionLevels: levels.filter(Boolean), topics };
}
