/**
 * Helpers over the normalized paper tree produced by validators/structure.js:
 * tree.sections[] → section.questions[] → node.children[] (sub-questions).
 * Papers without sections have one implicit section.
 */

/** Depth-first, pre-order (parent before children) — the paper's printed order. */
export function forEachNode(tree, fn) {
  tree.sections.forEach((section) => {
    const visit = (node, parent) => {
      fn(node, section, parent);
      node.children.forEach((child) => visit(child, node));
    };
    section.questions.forEach((question) => visit(question, null));
  });
}

export function treeStats(tree) {
  let questionCount = 0;
  let leafQuestionCount = 0;
  let containerQuestionCount = 0;
  let topicMappingCount = 0;

  forEachNode(tree, (node) => {
    questionCount += 1;
    if (node.isContainer) {
      containerQuestionCount += 1;
    } else {
      leafQuestionCount += 1;
      topicMappingCount += node.topics.length;
    }
  });

  return {
    sectionCount: tree.sections.filter((section) => !section.implicit).length,
    questionCount,
    leafQuestionCount,
    containerQuestionCount,
    topicMappingCount,
  };
}
