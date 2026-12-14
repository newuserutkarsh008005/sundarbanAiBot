import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { CatalogSchema } from '../src/modules/catalog/catalog.schema.js';
import { planCatalogImport } from '../src/modules/catalog/catalog.import.js';

const example = JSON.parse(await readFile(new URL('../docs/examples/catalog.example.json', import.meta.url), 'utf8'));
const parse = (raw) => CatalogSchema.parse(raw);
const empty = { subject: null, assessmentTypes: [], topics: [] };

function counter() {
  let n = 0;
  return () => `id-${(n += 1)}`;
}

/** Turns a plan's created rows into the "existing" state a second run would read. */
function applied(plan, previous = empty) {
  return {
    subject: plan.subject ?? previous.subject,
    assessmentTypes: [...previous.assessmentTypes, ...plan.assessmentTypes],
    topics: [...previous.topics, ...plan.topicLevels.flat()],
  };
}

test('example catalog is valid; codes uppercased, slugs lowercased', () => {
  const catalog = parse({ ...example, subject: { ...example.subject, code: 'dbms' } });
  assert.equal(catalog.subject.code, 'DBMS');
});

test('schema rejects duplicate slugs, duplicate codes and unknown keys', () => {
  const bad = structuredClone(example);
  bad.topics[2].slug = 'keys';
  bad.assessmentTypes.push({ code: 'QUIZ_1', name: 'again', kind: 'QUIZ' });
  bad.topics[0].colour = 'red';
  const result = CatalogSchema.safeParse(bad);
  assert.equal(result.success, false);
  const messages = result.error.issues.map((issue) => issue.message).join(' | ');
  assert.match(messages, /duplicate topic slug "keys"/);
  assert.match(messages, /duplicate assessment code "QUIZ_1"/);
  assert.ok(result.error.issues.some((issue) => issue.code === 'unrecognized_keys'));
});

test('first import creates everything with parents before children', () => {
  const plan = planCatalogImport(parse(example), empty, counter());
  assert.deepEqual(plan.counts.created, { subject: 1, assessmentTypes: 3, topics: 7 });
  assert.deepEqual(plan.topicLevels.map((level) => level.length), [3, 4]);
  const parentIds = new Set(plan.topicLevels[0].map((topic) => topic.id));
  assert.ok(plan.topicLevels[1].every((topic) => parentIds.has(topic.parentId)));
  assert.deepEqual(plan.differences, []);
});

test('re-import of the same file is a no-op (idempotent)', () => {
  const catalog = parse(example);
  const first = planCatalogImport(catalog, empty, counter());
  const second = planCatalogImport(catalog, applied(first), counter());
  assert.deepEqual(second.counts.created, { subject: 0, assessmentTypes: 0, topics: 0 });
  assert.equal(second.subject, null);
  assert.deepEqual(second.assessmentTypes, []);
  assert.deepEqual(second.topicLevels, []);
  assert.deepEqual(second.differences, []);
  assert.equal(second.counts.unchanged, 1 + 3 + 7);
});

test('changed fields are reported, never applied; additions are created; nothing is deleted', () => {
  const first = planCatalogImport(parse(example), empty, counter());
  const existing = applied(first);

  const edited = structuredClone(example);
  edited.subject.name = 'DBMS (renamed)';
  edited.assessmentTypes[0].kind = 'OTHER';
  edited.topics[0].children[0].name = 'Keys and Constraints';
  edited.topics[1].children.push({ slug: 'bcnf', name: 'BCNF' });
  edited.topics.splice(2, 1); // "sql" removed from the file
  const plan = planCatalogImport(parse(edited), existing, counter());

  assert.deepEqual(plan.counts.created, { subject: 0, assessmentTypes: 0, topics: 1 });
  assert.equal(plan.topicLevels[0][0].slug, 'bcnf');
  assert.equal(plan.topicLevels[0][0].parentId, existing.topics.find((t) => t.slug === 'normalization').id);
  assert.deepEqual(
    plan.differences.map((d) => `${d.record}.${d.field}`).sort(),
    ['assessment type QUIZ_1.kind', 'subject DBMS.name', 'topic keys.name'],
  );
  // The planner only ever produces create rows — there is no update or delete path.
  assert.deepEqual(Object.keys(plan).sort(), ['assessmentTypes', 'counts', 'differences', 'subject', 'topicLevels']);
});

test('moving a topic to another parent is reported, not applied', () => {
  const existing = applied(planCatalogImport(parse(example), empty, counter()));
  const moved = structuredClone(example);
  const [keys] = moved.topics[0].children.splice(0, 1);
  moved.topics[1].children.unshift(keys);
  const plan = planCatalogImport(parse(moved), existing, counter());
  assert.ok(plan.differences.some((d) => d.record === 'topic keys' && d.field === 'parent' && d.stored === 'relational-model'));
  assert.equal(plan.counts.created.topics, 0);
});
