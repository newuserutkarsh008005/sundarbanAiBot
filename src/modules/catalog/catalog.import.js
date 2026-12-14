import { uuidv7 } from '../../utils/uuidv7.js';

/**
 * Idempotent, additive catalog import.
 *  - Records missing from the database are created.
 *  - Records that already exist are NEVER updated: differing fields are
 *    reported as `differences` (not applied).
 *  - Records in the database but absent from the file are left untouched.
 *  - Nothing is ever deleted.
 * Running the same file twice creates nothing the second time.
 */

const sameText = (a, b) => (a ?? null) === (b ?? null);

/**
 * Pure planner.
 * @param catalog parsed CatalogSchema output
 * @param existing {{ subject: object|null, assessmentTypes: object[], topics: object[] }}
 */
export function planCatalogImport(catalog, existing, newId = uuidv7) {
  const plan = {
    subject: null, // row to create, or null when it exists
    assessmentTypes: [],
    topicLevels: [], // rows to create, grouped by depth (parents first)
    differences: [],
    counts: { created: { subject: 0, assessmentTypes: 0, topics: 0 }, unchanged: 0, differing: 0 },
  };
  const diff = (record, field, stored, incoming) => {
    plan.differences.push({ record, field, stored: stored ?? null, incoming: incoming ?? null });
  };

  // ── subject ──
  let subjectId;
  if (existing.subject) {
    subjectId = existing.subject.id;
    const before = plan.differences.length;
    if (!sameText(existing.subject.name, catalog.subject.name)) diff(`subject ${catalog.subject.code}`, 'name', existing.subject.name, catalog.subject.name);
    if (catalog.subject.description !== undefined && !sameText(existing.subject.description, catalog.subject.description)) {
      diff(`subject ${catalog.subject.code}`, 'description', existing.subject.description, catalog.subject.description);
    }
    plan.counts[plan.differences.length > before ? 'differing' : 'unchanged'] += 1;
  } else {
    subjectId = newId();
    plan.subject = { id: subjectId, code: catalog.subject.code, name: catalog.subject.name, description: catalog.subject.description ?? null };
    plan.counts.created.subject = 1;
  }

  // ── assessment types ──
  const typesByCode = new Map(existing.assessmentTypes.map((type) => [type.code, type]));
  for (const type of catalog.assessmentTypes) {
    const stored = typesByCode.get(type.code);
    if (!stored) {
      plan.assessmentTypes.push({ id: newId(), subjectId, code: type.code, name: type.name, kind: type.kind, sequence: type.sequence ?? null });
      plan.counts.created.assessmentTypes += 1;
      continue;
    }
    const before = plan.differences.length;
    const label = `assessment type ${type.code}`;
    if (!sameText(stored.name, type.name)) diff(label, 'name', stored.name, type.name);
    if (stored.kind !== type.kind) diff(label, 'kind', stored.kind, type.kind);
    if (type.sequence !== undefined && (stored.sequence ?? null) !== type.sequence) diff(label, 'sequence', stored.sequence, type.sequence);
    plan.counts[plan.differences.length > before ? 'differing' : 'unchanged'] += 1;
  }

  // ── topics ──
  const topicsBySlug = new Map(existing.topics.map((topic) => [topic.slug, topic]));
  const slugById = new Map(existing.topics.map((topic) => [topic.id, topic.slug]));

  const visit = (topics, parent, depth) => {
    topics.forEach((topic, index) => {
      const position = index + 1;
      const stored = topicsBySlug.get(topic.slug);
      let id;
      if (stored) {
        id = stored.id;
        const before = plan.differences.length;
        const label = `topic ${topic.slug}`;
        const storedParentSlug = stored.parentId ? slugById.get(stored.parentId) ?? null : null;
        if (storedParentSlug !== (parent?.slug ?? null)) diff(label, 'parent', storedParentSlug, parent?.slug ?? null);
        if (!sameText(stored.name, topic.name)) diff(label, 'name', stored.name, topic.name);
        if (topic.description !== undefined && !sameText(stored.description, topic.description)) {
          diff(label, 'description', stored.description, topic.description);
        }
        if (stored.position !== position) diff(label, 'position', stored.position, position);
        if (topic.isActive !== undefined && stored.isActive !== topic.isActive) diff(label, 'isActive', stored.isActive, topic.isActive);
        plan.counts[plan.differences.length > before ? 'differing' : 'unchanged'] += 1;
      } else {
        id = newId();
        (plan.topicLevels[depth] ??= []).push({
          id,
          subjectId,
          parentId: parent?.id ?? null,
          slug: topic.slug,
          name: topic.name,
          description: topic.description ?? null,
          position,
          isActive: topic.isActive ?? true,
        });
        plan.counts.created.topics += 1;
      }
      if (topic.children) visit(topic.children, { id, slug: topic.slug }, depth + 1);
    });
  };
  visit(catalog.topics, null, 0);
  plan.topicLevels = plan.topicLevels.filter(Boolean);

  return plan;
}

async function readExisting(db, subjectCode) {
  const subject = await db.subject.findUnique({
    where: { code: subjectCode },
    select: { id: true, code: true, name: true, description: true },
  });
  if (!subject) return { subject: null, assessmentTypes: [], topics: [] };
  const [assessmentTypes, topics] = await Promise.all([
    db.assessmentType.findMany({ where: { subjectId: subject.id }, select: { id: true, code: true, name: true, kind: true, sequence: true } }),
    db.syllabusTopic.findMany({
      where: { subjectId: subject.id },
      select: { id: true, slug: true, parentId: true, name: true, description: true, position: true, isActive: true },
    }),
  ]);
  return { subject, assessmentTypes, topics };
}

/**
 * Reads current state and applies the plan inside ONE transaction: either the
 * whole catalog file is imported or nothing is. With dryRun, only reads.
 */
export async function importCatalog(prisma, catalog, { dryRun = false } = {}) {
  if (dryRun) return planCatalogImport(catalog, await readExisting(prisma, catalog.subject.code));

  return prisma.$transaction(
    async (tx) => {
      const plan = planCatalogImport(catalog, await readExisting(tx, catalog.subject.code));
      if (plan.subject) await tx.subject.create({ data: plan.subject, select: { id: true } });
      if (plan.assessmentTypes.length > 0) await tx.assessmentType.createMany({ data: plan.assessmentTypes });
      for (const level of plan.topicLevels) await tx.syllabusTopic.createMany({ data: level });
      return plan;
    },
    { timeout: 30_000, maxWait: 10_000 },
  );
}
