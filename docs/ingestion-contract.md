# Ingestion contract (schemaVersion 1)

How to load the catalog and upload historical question papers. Data rules,
fingerprints and the full issue-code list are in [data-rules.md](data-rules.md).

Ingestion only stores what you upload. It never generates, infers or fills in
questions, answers or topics.

## 1. Catalog import (subjects, assessment types, topics)

Papers refer to a subject, an assessment type and topic slugs, which must exist
first. They are loaded from a JSON file with a CLI (there is no REST endpoint):

```bash
npm run catalog:import -- catalog/dbms.json --dry-run   # report only, no writes
npm run catalog:import -- catalog/dbms.json             # import
```

- **Additive and idempotent.** Missing records are created. Existing records
  are matched by subject `code`, assessment `code` and topic `slug`, and are
  **never updated**. Fields that differ are listed as "differences (NOT applied)".
  Records missing from the file are left untouched, and nothing is ever deleted.
  Running the same file again creates nothing.
- The whole file is imported in one transaction: all of it, or none of it.
- The command needs `DATABASE_URL`. It prints only counts and differences, never
  connection details.

Format (see [examples/catalog.example.json](examples/catalog.example.json)):

```jsonc
{
  "schemaVersion": 1,
  "subject": { "code": "DBMS", "name": "Database Management Systems", "description": "optional" },
  "assessmentTypes": [
    { "code": "QUIZ_1", "name": "Quiz 1", "kind": "QUIZ", "sequence": 1 }   // kind: QUIZ|MIDTERM|ENDTERM|ASSIGNMENT|OTHER
  ],
  "topics": [
    { "slug": "normalization", "name": "Normalization", "isActive": true,
      "children": [ { "slug": "normal-forms", "name": "Normal Forms" } ] }
  ]
}
```

Codes are uppercased (`A–Z 0–9 _`, at most 32 characters). Slugs are lowercase
hyphenated words, unique within the subject. A topic's position is its index
among its siblings. Nesting is limited to 6 levels.

## 2. Authentication

Every `/api/v1/ingestion/*` request must send the shared secret:

```
x-ingestion-key: <value of INGESTION_API_KEY>
```

- Set `INGESTION_API_KEY` (at least 16 characters) in your local `.env` only.
- If it is not set, every ingestion request gets **503 `INGESTION_NOT_CONFIGURED`**
  (fails closed).
- A missing or wrong key gets **401 `UNAUTHORIZED`**. The key is checked before
  the body is read, using a constant-time comparison. It is never logged or
  returned.

## 3. `POST /api/v1/ingestion/papers`

Uploads one complete paper as `application/json`. The body size limit is
`JSON_BODY_LIMIT` (default 5 MB). Add `?dryRun=true` to run every check and
predict the outcome without writing anything (not even a job row).

### Upload format

```jsonc
{
  "schemaVersion": 1,
  "subjectCode": "DBMS",
  "assessmentCode": "QUIZ_1",
  "paper": {
    "academicYear": "2025-26",        // "YYYY" or "YYYY-YY" (consecutive years)
    "term": "regular",                // optional, default "regular" (lowercased)
    "variant": "main",                // optional, default "main" (lowercased), e.g. "set-a"
    "examDate": "2025-09-15",         // "YYYY-MM-DD" | "YYYY-MM" | "YYYY"; precision is derived from the format
    "title": "Quiz 1",                // optional
    "totalMarks": 10,                 // > 0, at most 2 decimals; must equal the maximum attainable marks
    "durationMinutes": 30,            // optional
    "instructions": "…",              // optional
    "metadata": { }                   // optional free-form object, ≤ 16 KB
  },
  "source": { "filename": "quiz1-2025.pdf" },  // optional
  "sections": [ /* … */ ]             // EITHER sections OR questions (paper without sections)
}
```

Paper identity is `(subjectCode + assessmentCode, academicYear, term, variant)`.

**Section:** `{ "label": "A", "title"?, "instructions"?, "requiredAttempts"?: N, "questions": [ … ] }`.
`requiredAttempts` means "answer any N of the section's top-level questions".
Leave it out for "attempt all".

**Question:**

```jsonc
{
  "number": "3(a)",                  // as printed, unique within the paper
  "type": "MCQ",                     // MCQ|MSQ|NAT|DESCRIPTIVE|TRUE_FALSE|FILL_IN_BLANK|MATCH|OTHER
  "stem": "…",
  "marks": 2,                        // 0–9999.99, at most 2 decimals
  "negativeMarks": 0.5,              // optional, default 0
  "options": [ … ],                  // per type, see below
  "answer": { … },                   // optional; per type, see below
  "explanation": "…", "difficulty": "EASY|MEDIUM|HARD", "metadata": { },   // optional
  "topics": ["normal-forms"]         // leaf questions only; see below
  // or "subQuestions": [ … ]        // makes this a container question (max depth 3)
}
```

Questions are stored in **printed order**: depth-first, each parent before its
sub-questions. Only `metadata` objects accept arbitrary keys. Any other unknown
field is rejected, which catches typos such as `negitiveMarks`.

**Container questions** (those with `subQuestions`) have no options, answer or
topics. Their marks must equal the sum of their sub-questions' marks.

**Topics** (leaf questions): `["slug"]` for one topic (weight 1), or
`[{ "slug": "a", "weight": 0.6 }, { "slug": "b", "weight": 0.4 }]` for several.
Weights have at most 3 decimals and must sum to 1.

An object ref may also say who made the mapping: `"source": "SOURCE_FILE"`
(stated by the source document; the default, and what a bare slug means),
`"MODEL"` (proposed by a model, not yet reviewed) or `"MANUAL"` (approved by a
human reviewer). It is stored in `question_topics.source` (existing column; no
migration) and is part of the annotation comparison, so re-submitting an
identical paper with MODEL mappings replaced by MANUAL ones reports
`DUPLICATE_WITH_DIFFERENT_ANNOTATIONS` (stored rows are not changed).

### Options and answers by type

| Type | `options` | `answer` |
| --- | --- | --- |
| `MCQ` | required: 2–26 × `{ "key": "A", "text": "…" }` | `{ "keys": ["B"] }` (exactly one) |
| `MSQ` | required: 2–26 × `{ key, text }` | `{ "keys": ["A", "C"] }` (one or more) |
| `TRUE_FALSE` | none | `{ "value": true }` |
| `NAT` | none | `{ "value": 3.14, "tolerance"?: 0.01 }` or `{ "min": 3.1, "max": 3.2 }` |
| `FILL_IN_BLANK` | none | `{ "accepted": ["2NF", "second normal form"], "caseSensitive"?: false }` |
| `MATCH` | required: `{ "left": [{key,text}…], "right": [{key,text}…] }` | `{ "pairs": [["1", "B"], ["2", "A"]] }` |
| `DESCRIPTIVE` | none | `{ "modelAnswer": "…", "rubric"?: "…" }` |
| `OTHER` | anything | anything |

Option keys are 1–3 letters or digits, stored in uppercase. Answers are optional.
An objective question without an answer is stored with the warning
`MISSING_ANSWER`.

### Normalization

- **Stored text:** trimmed, Unicode NFC, `\r\n` → `\n`.
- **Codes:** uppercase. **Term, variant and slugs:** lowercase.
- **Marks and weights:** stored as exact decimals, computed in integer
  hundredths and thousandths (no floating-point totals).
- **Raw payload:** the original upload is stored unchanged in
  `ingestion_jobs.raw_payload`.

### Processing

1. Authenticate, then parse the JSON. Unreadable input returns 400 and no job
   is created.
2. Record an `IngestionJob` as `PROCESSING`, together with the raw payload.
3. Validate in three stages: shape, catalog references, rules. Every issue is
   collected, so you see all problems at once.
4. Compute the content hashes and the fingerprint, then decide the outcome:
   created, duplicate, conflict, or repeated content.
5. Write the paper, sections, questions and topic mappings, and mark the job
   `SUCCEEDED`, all in **one transaction** (30 s timeout). Any failure rolls back
   every paper row, and the job is marked `FAILED`.

If the process dies mid-upload, the job stays `PROCESSING`. `GET` then reports
it as `stale: true` after 5 minutes. No paper rows exist for it.

### Responses

**201 Created**

```json
{
  "jobId": "…", "status": "SUCCEEDED", "outcome": "CREATED",
  "paper": { "id": "…", "subjectCode": "DBMS", "assessmentCode": "QUIZ_1", "academicYear": "2025-26",
             "term": "regular", "variant": "main", "examDate": "2025-09-15", "examDatePrecision": "DAY" },
  "summary": { "sectionCount": 2, "questionCount": 6, "leafQuestionCount": 5, "containerQuestionCount": 1,
               "topicMappingCount": 6, "declaredTotalMarks": "10.00", "computedTotalMarks": "10.00",
               "repeatedQuestionCount": 0, "contentFingerprint": "v1:…" },
  "warnings": []
}
```

**200 Duplicate** (same identity and fingerprint; nothing stored except the job):

```json
{ "jobId": "…", "status": "DUPLICATE", "outcome": "DUPLICATE", "existingPaperId": "…", "warnings": [] }
```

**200 Dry run:** `{ "outcome": "VALID", "predictedOutcome": "CREATED" | "DUPLICATE" | "CONFLICT", "summary"?, "existingPaperId"?, "errors"?, "warnings" }`.
A dry run with validation errors returns 422 (without a `jobId`).

**Errors** use the standard envelope:

```json
{ "error": { "code": "INGESTION_VALIDATION_FAILED", "message": "…", "requestId": "…",
             "details": { "jobId": "…", "errorCount": 1,
                          "errors": [ { "severity": "error", "code": "TOTAL_MARKS_MISMATCH", "path": "paper.totalMarks",
                                        "message": "…", "details": { "declared": "12.00", "computed": "10.00" } } ],
                          "warnings": [] } } }
```

| Status | Code |
| --- | --- |
| 400 | `INVALID_JSON` |
| 401 | `UNAUTHORIZED` |
| 409 | `PAPER_IDENTITY_CONFLICT` (`details.jobId`, `details.existingPaperId`) |
| 422 | `INGESTION_VALIDATION_FAILED` |
| 500 | `INTEGRITY_BACKSTOP`, `INTERNAL_ERROR` |
| 503 | `INGESTION_NOT_CONFIGURED`, `DATABASE_UNAVAILABLE`, `TRANSACTION_TIMEOUT` |

## 4. `GET /api/v1/ingestion/jobs/:jobId`

Returns the report for any upload attempt. Add `?includePayload=true` to include
the original JSON.

```json
{
  "id": "…", "status": "SUCCEEDED|DUPLICATE|FAILED|PROCESSING",
  "outcome": "CREATED|DUPLICATE|CONFLICT|FAILED|PROCESSING",
  "paperId": "…|null", "existingPaperId": "…|null", "requestId": "…", "sourceFilename": "…",
  "errors": [], "warnings": [], "summary": { },
  "startedAt": "…", "finishedAt": "…", "stale": false
}
```

Unknown or malformed ids return 404.

## Example

[examples/paper.example.json](examples/paper.example.json) is a small
**illustrative** paper that uses the topics in the example catalog. It is not a
real historical paper, and nothing ingests it automatically.

```bash
curl -sS -X POST "http://localhost:4000/api/v1/ingestion/papers?dryRun=true" \
  -H "content-type: application/json" \
  -H "x-ingestion-key: $INGESTION_API_KEY" \
  --data-binary @path/to/your-paper.json
```
