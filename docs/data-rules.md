# Data rules and terminology

Rules for how historical papers are identified, stored and counted. The database
enforces what it can (see *Enforcement* below); the ingestion service enforces
the rest. The upload format itself is specified in
[ingestion-contract.md](ingestion-contract.md). Terms in **bold** are used consistently in code, API responses
and documentation.

## Paper identity and uploads

**Paper identity** — unique `(assessment type, academic year, term, variant)`.

**Content fingerprint** (`question_papers.content_fingerprint`) — answers "is this
the same paper?". It is indexed but deliberately **not unique**. See
[Fingerprints](#fingerprints) for the exact definition.

Every authenticated upload whose body parses as JSON creates exactly one
`IngestionJob` row (with its own copy of the raw
payload). What else happens depends on the outcome:

| Outcome | When | Job status | Rows created besides the job | HTTP |
| --- | --- | --- | --- | --- |
| **New paper** | Identity is new; fingerprint matches no paper | `SUCCEEDED` | 1 `QuestionPaper` + its sections, questions, topic mappings | 201 |
| **New paper with repeated content** | Identity is new; fingerprint matches paper(s) with other identities | `SUCCEEDED`, warning `REPEATED_CONTENT` (`matchingPaperIds`) | Same as above — repeats are valid historical data | 201 |
| **Duplicate upload** | Same identity **and** same fingerprint as an existing paper | `DUPLICATE`; `summary.existingPaperId` | **None.** No `QuestionPaper`, `PaperSection`, `Question` or `QuestionTopic` rows | 200 |
| **Identity conflict** | Same identity, different fingerprint | `FAILED`, error `PAPER_IDENTITY_CONFLICT` | None | 409 |
| **Invalid upload** | Validation fails | `FAILED`, `errors[]` | None | 422 |
| **Unreadable request** | Not JSON / not authenticated | *no job* | None | 400 / 401 |

- "Duplicate" refers **only** to the duplicate-upload row above. Identical content
  under a different identity is **repeated content**, never a duplicate.
- Retrying the same upload is therefore idempotent: it always resolves to the
  same paper and only adds a job record.
- Two simultaneous uploads with the same identity are serialized by the unique
  identity index; the loser re-reads the existing paper and becomes either a
  **duplicate upload** or an **identity conflict**.
- Question-level repeats (`questions.content_hash` matches in earlier papers) are
  reported in `summary.repeatedQuestionCount` for information only.
- A **duplicate upload** never changes the stored paper. If the upload's
  annotations (fields outside the fingerprint, e.g. title, exam date, topics,
  explanations) differ from what is stored, the response carries the warning
  `DUPLICATE_WITH_DIFFERENT_ANNOTATIONS` listing the differing fields; nothing is
  updated. Corrections will need a dedicated update endpoint (not yet built).

### 400 vs 422

| Status | Meaning | Job row? |
| --- | --- | --- |
| **400** `INVALID_JSON` | The body cannot be read: malformed JSON or not `application/json`. | No — there is no payload to keep. |
| **401** `UNAUTHORIZED` | Missing or wrong `x-ingestion-key` (checked before the body is read). | No |
| **422** `INGESTION_VALIDATION_FAILED` | The body is JSON but breaks the contract or a data rule (any stage). All errors and warnings are returned together. | Yes, `FAILED`, raw payload kept |

## Fingerprints

All hashing uses a canonical form: Unicode **NFKC**, lowercase, all whitespace
runs collapsed to one space, trimmed; objects serialized as JSON with sorted
keys; marks as fixed 2-decimal strings. Both values are `"v1:" + sha256(hex)`;
the version prefix allows the definition to change later without ambiguity.

**`questions.content_hash`** — "is this the same question?"

| Included | Excluded |
| --- | --- |
| question type, stem, option texts (sorted, so option order and letters do not matter) | answer, marks, negative marks, number, explanation, difficulty, topics, metadata |

**`question_papers.content_fingerprint`** — "is this the same paper?"

| Included | Excluded |
| --- | --- |
| per section: number of top-level questions and `requiredAttempts` (after N = M normalization) | subject / assessment / academic year / term / variant (identity) |
| per question, in printed order: depth, `content_hash`, marks, negative marks | exam date, title, duration, instructions, metadata |
| per question: answer, with option keys replaced by the option **texts** | section labels and titles, question numbers |
| | explanations, difficulty, topic mappings |

Consequences:

- Re-lettering or reordering options does not change either hash.
- Changing a mark, an answer, a stem or the section structure changes the
  fingerprint (→ a different paper: conflict under the same identity).
- Changing only a title, date, explanation or topic mapping does not (→ a
  duplicate, with `DUPLICATE_WITH_DIFFERENT_ANNOTATIONS`).

## Questions and marks

- **Leaf question** — has no sub-questions. **Container question** — has sub-questions.
- A container's marks are stored as printed and must equal the sum of its
  children's marks (±0.01). Maximum nesting depth: 3.
- A sub-question belongs to the **same paper** as its parent (database-enforced)
  and to the **same section** as its parent — both in the same section, or both
  without a section. Ingestion guarantees this by construction (sub-questions are
  nested inside their parent in the upload and inherit its section); a database
  trigger is the backstop.
- A question's section belongs to the same paper as the question
  (database-enforced).
- Only **leaf** questions carry topic mappings, so topic marks can never include
  a container's marks.
- Paper totals are computed from **top-level** questions using the section rules
  below. Never `SUM(questions.marks)` across a paper.

## Section attempt rules

`paper_sections.required_attempts` (N) over the section's M top-level questions:

| Rule | Stored | Validation |
| --- | --- | --- |
| Attempt all | `NULL` | — |
| Attempt any N of M | `N` | integer, `1 <= N < M` (N = M is stored as `NULL`) |

Questions without a section form an implicit attempt-all section.

**Section marks (maximum attainable)** = sum of all marks (attempt all), or the sum
of the N largest top-level marks (any N of M). The sum over sections must equal the
paper's declared `total_marks` (±0.01).

| Example | Marks | Section marks |
| --- | --- | --- |
| Attempt all | 2, 2, 2 | 6 |
| Any 1 of 2 | 14, 14 | 14 |
| Any 2 of 4 | 5, 5, 5, 5 | 10 |
| Any 2 of 4, unequal | 5, 5, 6, 4 | 11 (warning `UNEQUAL_CHOICE_MARKS`) |

## Raw vs choice-adjusted topic marks

Two separate measures, always reported side by side and never mixed:

- **Raw topic marks** = Σ (leaf marks × topic weight). What appeared on the paper.
- **Choice-adjusted topic marks** = raw × N/M for questions in an "any N of M"
  section (× 1 for attempt-all). Models the expected exposure when students
  choose.

Neither is stored in `questions.marks`; both are derived at analysis time.

> **Approximation.** N/M assumes every question in the section is equally likely
> to be attempted. When the questions have **unequal marks**, it no longer matches
> the section's maximum attainable marks. Example: any 2 of {5, 5, 6, 4} → the
> section is worth 11, but the choice-adjusted sum is (2/4) × 20 = 10. When marks
> are equal the two agree (any 2 of {5, 5, 5, 5} → 10 and 10). Treat
> choice-adjusted marks as an estimate of exposure, not as marks attainable.

More complex choices (either/or pairs, several choice groups per section, choice
among sub-parts) will need a `ChoiceGroup` table later; until then they cannot be
expressed in the upload contract.

## Topic weights

- One topic → weight **1.000** (implicit); any other weight is an error.
- Two or more topics → every topic needs an explicit weight, `0 < w <= 1`, at
  most 3 decimals, summing to 1 within ±0.001 (compared as integer thousandths).
- No repeated topic, and no topic together with its own ancestor or descendant.
- Container questions cannot carry topics.
- A leaf with no topic is a **warning** (`UNMAPPED_QUESTION`), not an error.

## Enforcement

The **ingestion validator is the primary layer**: it checks every rule below
before writing and returns structured errors. Database rules are backstops that
also protect writes made outside the ingestion service.

| Rule | Database | Ingestion validator |
| --- | :---: | :---: |
| Paper identity unique; codes, slugs, positions unique | ✅ unique indexes | ✅ |
| Foreign keys and delete behaviours | ✅ | — |
| Question's section is in the same paper | ✅ composite FK `(paper_id, section_id)` | ✅ |
| Sub-question's parent is in the same paper | ✅ composite FK `(paper_id, parent_id)` | ✅ |
| Topic is in the same subject as the question's paper | ✅ trigger `question_topics_same_subject_trg` | ✅ |
| Sub-question is in the same section as its parent | ✅ deferred trigger `questions_same_section_as_parent_trg` | ✅ by construction |
| Topic parent is in the same subject; no topic cycles | `parent_id <> id` only | ✅ catalog import (topic trees are nested in one subject's file) |
| `marks >= 0`, `negative_marks >= 0`, `total_marks > 0` | ✅ CHECK | ✅ |
| `required_attempts > 0`; academic year format | ✅ CHECK | ✅ |
| `0 < weight <= 1` | ✅ CHECK | ✅ |
| Container marks = sum of children; depth ≤ 3 | — | ✅ |
| Leaf-only topic mappings | — | ✅ |
| `N < M`; section totals; paper total | — | ✅ |
| Weight presence, sum (±0.001) and ancestor overlap | — | ✅ |
| Upload outcomes (duplicate, repeated content, conflict) | identity index only | ✅ |
| Unmapped leaf → warning `UNMAPPED_QUESTION` | — | ✅ |

## Issue codes

Every ingestion problem is reported as
`{ severity, code, path, message, questionNumber?, details? }`. `path` points into
the uploaded JSON (e.g. `sections[1].questions[0].marks`). At most 200 errors and
200 warnings are returned (`truncated: true` beyond that). **Errors** reject the
upload; **warnings** never do.

| Code | Severity | Stage | Meaning |
| --- | --- | --- | --- |
| `SCHEMA_VIOLATION` | error | 1 shape | Missing/unknown field, wrong type, length, range or decimal precision |
| `TOO_MANY_QUESTIONS` | error | 1 | More than 500 questions including sub-questions |
| `MAX_DEPTH_EXCEEDED` | error | 1 | Nesting deeper than 3 levels |
| `INVALID_OPTIONS_FOR_TYPE` | error | 1 | Options missing, malformed or not allowed for the question type |
| `INVALID_ANSWER_FOR_TYPE` | error | 1 | Answer shape wrong for the type (or repeated keys) |
| `DUPLICATE_OPTION_KEY` | error | 1 | Two options share a key (case-insensitive) |
| `ANSWER_KEY_NOT_IN_OPTIONS` | error | 1 | Answer refers to a key that is not an option |
| `CONTAINER_HAS_ANSWER` | error | 1 | A question with sub-questions has options or an answer |
| `CONTAINER_HAS_TOPICS` | error | 1 | A question with sub-questions has topics |
| `UNKNOWN_SUBJECT` | error | 2 references | `subjectCode` not in the catalog |
| `UNKNOWN_ASSESSMENT` | error | 2 | `assessmentCode` not defined for the subject |
| `UNKNOWN_TOPIC` | error | 2 | Topic slug not defined for the subject |
| `TOPIC_ANCESTOR_OVERLAP` | error | 2 | A question maps a topic together with its ancestor/descendant |
| `TOPIC_INACTIVE` | warning | 2 | Mapped topic is retired; mapping is kept |
| `DUPLICATE_TOPIC` | error | 3 rules | Same topic listed twice on one question |
| `SINGLE_TOPIC_WEIGHT_NOT_ONE` | error | 3 | One topic with a weight other than 1 |
| `MISSING_TOPIC_WEIGHT` | error | 3 | Several topics but a weight is missing |
| `TOPIC_WEIGHTS_SUM` | error | 3 | Weights do not sum to 1 (±0.001) |
| `UNMAPPED_QUESTION` | warning | 3 | Leaf question has no topic |
| `CHILD_MARKS_MISMATCH` | error | 3 | Container marks ≠ sum of sub-question marks (±0.01) |
| `INVALID_REQUIRED_ATTEMPTS` | error | 3 | `requiredAttempts` > number of questions in the section |
| `REQUIRED_ATTEMPTS_NORMALIZED` | warning | 3 | N = M, stored as attempt-all (`NULL`) |
| `UNEQUAL_CHOICE_MARKS` | warning | 3 | "Any N of M" over questions with different marks |
| `TOTAL_MARKS_MISMATCH` | error | 3 | Declared total ≠ maximum attainable marks (±0.01) |
| `DUPLICATE_SECTION_LABEL` | error | 3 | Two sections share a label (case-insensitive) |
| `DUPLICATE_QUESTION_NUMBER` | error | 3 | Two questions share a number (normalized) |
| `EXAM_DATE_IN_FUTURE` | error | 3 | Exam date after today — historical papers only |
| `EXAM_DATE_OUTSIDE_ACADEMIC_YEAR` | warning | 3 | Exam year outside the academic year's span |
| `MISSING_ANSWER` | warning | 3 | Objective question (MCQ, MSQ, NAT, TRUE_FALSE, FILL_IN_BLANK, MATCH) without an answer |
| `NEGATIVE_MARKS_EXCEED_MARKS` | warning | 3 | Negative marks larger than the question's marks |
| `REPEATED_CONTENT` | warning | duplicates | Same fingerprint as paper(s) with another identity (`details.matchingPaperIds`) |
| `DUPLICATE_WITH_DIFFERENT_ANNOTATIONS` | warning | duplicates | Duplicate upload whose annotations differ; nothing updated (`details.differences`) |
| `PAPER_IDENTITY_CONFLICT` | error (409) | duplicates | Same identity, different fingerprint (`details.existingPaperId`) |
| `TRANSACTION_TIMEOUT` | error (503) | persist | Transaction exceeded 30 s; rolled back |
| `INTEGRITY_BACKSTOP` | error (500) | persist | A database CHECK/trigger/constraint rejected the data the validator accepted (indicates a validator gap); rolled back |
| `INTERNAL_ERROR` | error (500) | any | Unexpected failure; rolled back |

Request-level codes (error envelope, no issue list): `INVALID_JSON` (400),
`UNAUTHORIZED` (401), `NOT_FOUND` (404), `INGESTION_VALIDATION_FAILED` (422),
`INGESTION_NOT_CONFIGURED` (503), `DATABASE_UNAVAILABLE` (503).

## Database triggers

Both live in the hand-written block of the initial migration (Prisma does not
track triggers, functions or CHECK constraints — preserve that block).

### `question_topics_same_subject_trg`

- `BEFORE INSERT OR UPDATE OF question_id, topic_id` on `question_topics`, per row.
- Rejects a mapping when the topic's subject differs from the subject of the
  question's paper (`questions → question_papers → assessment_types`).
- If the question or topic does not exist, it lets the foreign keys report the error.
- Error: SQLSTATE `23514` (check_violation), message starting `question_topics:`.
- Known gap: later changes higher up the chain (moving a question to another
  paper, a paper to another assessment type, or an assessment type / topic to
  another subject) are not re-checked. No planned feature performs those updates.

### `questions_same_section_as_parent_trg`

- Constraint trigger, `AFTER INSERT OR UPDATE OF parent_id, section_id` on
  `questions`, per row, **`DEFERRABLE INITIALLY DEFERRED`**.
- Requires a sub-question's `section_id` to be identical to its parent's,
  including NULL: both NULL passes; NULL vs. a section fails either way.
- Checks both directions for every affected row: the row against its parent
  (child inserted, re-parented or moved) and against its children (parent moved).
- Runs at **COMMIT**: a parent and its children can be moved together in one
  transaction (in one statement or several). A violation makes the COMMIT fail
  and rolls back the whole transaction. The row is re-read at commit time, so
  later changes in the same transaction count; deleted rows are skipped.
- To surface the error at the offending statement while debugging:
  `SET CONSTRAINTS questions_same_section_as_parent_trg IMMEDIATE;`
- Error: SQLSTATE `23514` (check_violation), message starting `questions:`.
- With Prisma, a violation surfaces when the interactive transaction commits.
  The ingestion validator rejects such data before any write, so in normal
  operation this trigger never fires.
