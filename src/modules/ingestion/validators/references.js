import { forEachNode } from '../domain/tree.js';

/**
 * Stage 2 — resolves catalog references (read-only queries) and annotates each
 * leaf topic reference with its topicId. Loads the subject's whole topic tree
 * once (small) to check slugs, inactive topics and ancestor overlap.
 */
export async function resolveReferences(tree, repo, collector) {
  const subject = await repo.findSubjectByCode(tree.subjectCode);
  if (!subject) {
    collector.error(
      'UNKNOWN_SUBJECT',
      'subjectCode',
      `Subject "${tree.subjectCode}" does not exist; add it with npm run catalog:import`,
    );
    return { subject: null, assessmentType: null };
  }

  const assessmentType = await repo.findAssessmentType(subject.id, tree.assessmentCode);
  if (!assessmentType) {
    collector.error(
      'UNKNOWN_ASSESSMENT',
      'assessmentCode',
      `Assessment type "${tree.assessmentCode}" does not exist for subject "${tree.subjectCode}"`,
    );
  }

  const topics = await repo.listTopics(subject.id);
  const bySlug = new Map(topics.map((topic) => [topic.slug, topic]));
  const byId = new Map(topics.map((topic) => [topic.id, topic]));

  forEachNode(tree, (node) => {
    if (node.isContainer) return;
    const resolved = [];
    for (const ref of node.topics) {
      const topic = bySlug.get(ref.slug);
      if (!topic) {
        collector.error('UNKNOWN_TOPIC', ref.path, `Topic "${ref.slug}" does not exist for subject "${tree.subjectCode}"`, {
          questionNumber: node.number,
        });
        continue;
      }
      ref.topicId = topic.id;
      if (!topic.isActive) {
        collector.warning('TOPIC_INACTIVE', ref.path, `Topic "${ref.slug}" is retired (inactive); mapping kept`, {
          questionNumber: node.number,
        });
      }
      resolved.push({ ref, topic });
    }

    for (let i = 0; i < resolved.length; i += 1) {
      for (let j = i + 1; j < resolved.length; j += 1) {
        const a = resolved[i].topic;
        const b = resolved[j].topic;
        if (a.id !== b.id && (isAncestor(a, b, byId) || isAncestor(b, a, byId))) {
          collector.error(
            'TOPIC_ANCESTOR_OVERLAP',
            resolved[j].ref.path,
            `Topics "${a.slug}" and "${b.slug}" are in the same branch (one contains the other); map only one`,
            { questionNumber: node.number, details: { topics: [a.slug, b.slug] } },
          );
        }
      }
    }
  });

  return { subject, assessmentType };
}

function isAncestor(candidate, topic, byId) {
  let current = topic.parentId;
  for (let steps = 0; current && steps < 1000; steps += 1) {
    if (current === candidate.id) return true;
    current = byId.get(current)?.parentId ?? null;
  }
  return false;
}
