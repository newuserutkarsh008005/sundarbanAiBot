import { z } from 'zod';

/**
 * Catalog file contract (schemaVersion 1): one subject, its assessment types
 * and its syllabus topic tree. Imported with `npm run catalog:import -- <file>`.
 */

const code = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z0-9_]{1,32}$/, 'must be 1-32 letters, digits or underscores');
const slug = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'must be lowercase words joined by hyphens, e.g. "er-model"')
  .max(100);
const name = z.string().trim().min(1).max(200);
const description = z.string().trim().max(5000).optional();

const TopicSchema = z.strictObject({
  slug,
  name,
  description,
  isActive: z.boolean().optional(),
  get children() {
    return z.array(TopicSchema).max(200).optional();
  },
});

export const CatalogSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    subject: z.strictObject({ code, name, description }),
    assessmentTypes: z
      .array(
        z.strictObject({
          code,
          name,
          kind: z.enum(['QUIZ', 'MIDTERM', 'ENDTERM', 'ASSIGNMENT', 'OTHER']),
          sequence: z.number().int().min(0).max(1000).optional(),
        }),
      )
      .max(100)
      .default([]),
    topics: z.array(TopicSchema).max(500).default([]),
  })
  .superRefine((catalog, ctx) => {
    const codes = new Set();
    catalog.assessmentTypes.forEach((type, index) => {
      if (codes.has(type.code)) {
        ctx.addIssue({ code: 'custom', path: ['assessmentTypes', index, 'code'], message: `duplicate assessment code "${type.code}"` });
      }
      codes.add(type.code);
    });

    const slugs = new Set();
    let count = 0;
    const visit = (topics, path, depth) => {
      topics.forEach((topic, index) => {
        count += 1;
        const here = [...path, index];
        if (slugs.has(topic.slug)) {
          ctx.addIssue({ code: 'custom', path: [...here, 'slug'], message: `duplicate topic slug "${topic.slug}"` });
        }
        slugs.add(topic.slug);
        if (depth > 6) ctx.addIssue({ code: 'custom', path: here, message: 'topics may be nested at most 6 levels deep' });
        if (topic.children) visit(topic.children, [...here, 'children'], depth + 1);
      });
    };
    visit(catalog.topics, ['topics'], 1);
    if (count > 2000) ctx.addIssue({ code: 'custom', path: ['topics'], message: 'a catalog may contain at most 2000 topics' });
  });
