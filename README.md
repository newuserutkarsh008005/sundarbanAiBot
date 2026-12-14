# Predictive Academic Intelligence System

A local MVP for MAD1 Quiz 1 that serves a student web app and its API from one Node
server: invitation-only sign-in, a dashboard, concept-wise progress and predictions,
personalised practice built from real past-paper questions, graded results, weaknesses with
recommended resources, and reassessments. Everything is stored in PostgreSQL (Neon), so
progress survives logout and server restarts.

**Current stage:** local MVP working end to end (see "Student app" below). Migration
`20261213120000_student_auth_learning` is applied to the Neon database. It is **not**
deployed publicly.

## Student app — quick start

```bash
npm install
npm run build            # prisma generate (required)
cp .env.example .env     # first time only; fill in DATABASE_URL, DIRECT_URL, AUTH_HMAC_SECRET
npm start                # http://localhost:4000
```

- Web app: <http://localhost:4000/> (log in at `#/login`)
- API: <http://localhost:4000/api/v1> · health: <http://localhost:4000/api/v1/health>
- Stop with Ctrl-C (SIGTERM shuts down gracefully).

### Onboarding students (invitation only — there is no public registration)

1. Put institutional emails in a file, one per line (`#` starts a comment).
2. `npm run students:provision -- --emails-file invites.txt --dry-run` to check, then without `--dry-run`.
3. Temporary passwords are **never printed**. They are written to a new
   `~/aib-provisioning-<timestamp>.txt` (mode 0600), whose path is printed. Give each
   student their password through a private channel, then delete that file.
4. On first sign-in the student must choose a new password (12–128 characters) before
   anything else is available.

Other modes: `--reset` (new temporary password for a lost one, revokes sessions),
`--revoke-sessions`, `--deactivate` (sign-in blocked; **nothing is deleted**).

### Data retention and erasure — UNRESOLVED

No retention or erasure policy has been established. The system therefore implements no
irreversible deletion of student data and makes no claim of legal compliance. Deactivation
only blocks sign-in. This must be decided before real students are onboarded at scale.

### What the app does and does not claim

- Questions, options and answer keys come from the extracted past papers. Answer keys are
  **unofficial**; concept and resource mappings are **proposed, unreviewed**, and the UI says so.
- Explanations are shown only where a verified one exists; otherwise the app says none is available.
- Practice is assembled from existing questions. The paid AI question generator is
  **disabled** (it would need separate approval and must not invent academic content).
- Predictions use the frozen baseline v1 (EWMA, half-life 2); it is read-only.

### Tests

```bash
npm test                 # unit tests (no database)
npm run test:python      # Python model/pipeline tests
# These write disposable, deactivated itest-*@example.edu students to the named target.
STUDENT_ITEST_BRANCH=<neon-branch> STUDENT_ITEST_DATABASE=<db> npm run test:students  # API, isolation, concurrency, restart E2E
STUDENT_ITEST_BRANCH=<neon-branch> STUDENT_ITEST_DATABASE=<db> npm run test:ui        # real Chrome, desktop + phone
npm run test:integration # ingestion itest; refuses to run unless .env points at a non-default dev branch
```

`test:ui` uses the installed Google Chrome through `playwright-core` (no browser download).

## Requirements

- Node.js **20.12+** (developed on Node 24). Uses built-in `.env` loading,
  `--watch` and the `node:test` runner, so no dotenv/nodemon/test framework is needed.
- npm
- A Neon PostgreSQL database (optional for local development and tests)

## Getting started

```bash
npm install              # @prisma/client's own install hook generates the client
cp .env.example .env     # optional — the server runs without a database
npm run dev              # starts with auto-restart on file changes
```

Run `npm run db:generate` after every change to `prisma/schema.prisma`.

## Production build and deploy

Prisma Client generation is an explicit build step, so it never depends on
install hooks (which are skipped with `--ignore-scripts`):

```bash
npm ci                      # full install, includes the Prisma CLI
npm run build               # prisma generate
npm prune --omit=dev        # optional: drop dev-only packages (generated client is kept)
npm run db:migrate:deploy   # release step; uses DIRECT_URL
npm start
```

Then:

```bash
curl http://localhost:4000/api/v1/health
curl -i http://localhost:4000/api/v1/health/ready
```

## Scripts

| Script                        | What it does                                                         |
| ----------------------------- | -------------------------------------------------------------------- |
| `npm start`                   | Start the server                                                     |
| `npm run dev`                 | Start with `node --watch` (restarts on changes)                      |
| `npm test`                    | Run the automated tests (`node:test`; never touches a real database) |
| `npm run build`               | Production build step: generate Prisma Client                        |
| `npm run db:generate`         | Generate Prisma Client from `prisma/schema.prisma`                   |
| `npm run db:validate`         | Validate the schema (needs `DATABASE_URL`/`DIRECT_URL` set)          |
| `npm run db:validate:offline` | Validate the schema with placeholder URLs if none are set            |
| `npm run db:migrate:status`   | Show which migrations are applied (connects to `DIRECT_URL`)         |
| `npm run db:migrate:deploy`   | Apply pending migrations (connects to `DIRECT_URL`)                  |
| `npm run db:migrate:dev`      | Create/apply migrations in **development only** (uses a shadow DB)   |
| `npm run catalog:import -- <file> [--dry-run]` | Idempotently import a subject catalog JSON (connects to `DATABASE_URL`) |

## Environment variables

Validated at startup with Zod; the server refuses to start on invalid values.
Real environment variables take precedence over `.env`. `.env` is git-ignored —
never commit secrets.

| Variable          | Default       | Description                                                       |
| ----------------- | ------------- | ----------------------------------------------------------------- |
| `NODE_ENV`        | `development` | `development`, `test` or `production`                             |
| `PORT`            | `4000`        | HTTP port                                                         |
| `LOG_LEVEL`       | `info`        | `debug`, `info`, `warn`, `error` or `silent`                      |
| `JSON_BODY_LIMIT` | `5mb`         | Max JSON request body size                                        |
| `DATABASE_URL`    | _(empty)_     | Neon **pooled** URL for the app. Optional except in production    |
| `DIRECT_URL`      | _(empty)_     | Neon **direct** URL, used only by the Prisma CLI for migrations   |
| `INGESTION_API_KEY` | _(empty)_   | Secret for the `x-ingestion-key` header (≥ 16 chars). Empty → ingestion disabled (503) |

## Database

- **ORM:** Prisma 6.19.3 (`prisma` and `@prisma/client` pinned exactly).
- **Schema:** `prisma/schema.prisma`. Tables use snake_case names.
- **Migrations:** `prisma/migrations/`. The initial migration was generated offline
  with `prisma migrate diff --from-empty --to-schema-datamodel` and ends with a
  clearly marked block of hand-written SQL (8 CHECK constraints and two triggers)
  that Prisma does not track — preserve it when regenerating.

### Data model

`Subject` → `AssessmentType` (Quiz 1, End-term…) → `QuestionPaper` → `PaperSection`
→ `Question` (with sub-questions) ↔ `SyllabusTopic` (hierarchical) via
`QuestionTopic` (weighted). `IngestionJob` records every upload and keeps the
original JSON.

- **Paper identity:** unique `(assessment type, academic year, term, variant)`.
- **Content fingerprint:** indexed, deliberately *not* unique — the same questions
  in another year are valid data (**repeated content**, reported as a warning).
- **Duplicate upload:** same identity and same fingerprint → an `IngestionJob`
  with status `DUPLICATE` is recorded, but **no** new paper, section, question or
  topic-mapping rows are created.
- **Topic marks** come only from leaf questions (only leaves carry topic mappings).
  Raw and choice-adjusted marks are kept separate; the N/M choice adjustment is an
  approximation when marks are unequal.

Full rules, terminology and the database/application enforcement split:
[`docs/data-rules.md`](docs/data-rules.md).

### Applying the initial migration (when a dev database is available)

1. Create a Neon **development branch** — never run `migrate dev` or `db push`
   against production.
2. Put its pooled URL in `DATABASE_URL` and direct URL in `DIRECT_URL` in `.env`.
3. Review `prisma/migrations/*_init/migration.sql`.
4. `npm run db:migrate:deploy`, then `npm run db:migrate:status`.
5. `curl -i localhost:4000/api/v1/health/ready` should return 200.

Production deploys use `prisma migrate deploy` only.

## Project structure

```
docs/
  data-rules.md          Identity, outcomes, fingerprints, marks/weight rules, issue codes
  ingestion-contract.md  Catalog file + paper upload format, endpoints, responses
  examples/              Illustrative catalog and paper JSON (not real data)
scripts/
  catalog-import.js      CLI behind `npm run catalog:import`
prisma/
  schema.prisma          Prisma data model
  migrations/            SQL migrations + migration_lock.toml
src/
  app.js                 Express app factory (no port binding; used by tests)
  server.js              Entry point: listen, graceful shutdown (HTTP + DB pool)
  config/
    env.js               Loads .env, validates and exports frozen config
    database.js          Shared PrismaClient, checkDatabase(), disconnectDatabase()
  middleware/
    requestId.js         Assigns/echoes X-Request-Id
    requestLogger.js     One log line per request with status and duration
    notFound.js          404 for unmatched routes
    errorHandler.js      Converts all errors to a consistent JSON envelope
    requireIngestionKey.js  x-ingestion-key check (constant-time, fails closed)
  modules/
    catalog/             Catalog file schema + additive, idempotent import
    ingestion/           Routes, controller, service (pipeline), repository (Prisma)
      validators/        Stage 1 shape/type checks, stage 2 references, stage 3 rules
      domain/            Normalization, fingerprints, row building, issues, annotations
  routes/
    index.js             /api/v1 root router
    health.routes.js     GET /api/v1/health, GET /api/v1/health/ready
  utils/
    AppError.js          Typed client-facing error
    uuidv7.js            Time-ordered UUIDv7 ids generated in the application
    logger.js            Levelled logger (pretty in dev, JSON lines in production)
tests/
  app.test.js            HTTP-level tests against an ephemeral server
  database.test.js       checkDatabase() with fake clients (up/down/timeout)
  ingestion.*.test.js    Validators, fingerprints, pipeline and routes (in-memory repository)
  catalog.test.js        Catalog schema and import planning
  helpers/               In-memory ingestion repository and fixtures
```

## API

Base path: `/api/v1`. Every response includes an `X-Request-Id` header. Send your
own `X-Request-Id` (letters, digits, `_ . -`, max 128 chars) to trace a request.

### `GET /api/v1/health` — liveness

Always `200` while the process is serving. `status` is `"ok"` when the database is
up and `"degraded"` when it is down or not configured.

```json
{
  "status": "ok",
  "service": "academic-intelligence-backend",
  "version": "0.1.0",
  "environment": "development",
  "uptimeSeconds": 12,
  "timestamp": "2026-12-12T17:00:42.978Z",
  "database": { "status": "up", "latencyMs": 4 }
}
```

`database.status` is `up`, `down` (with a short `error` code, never connection
details) or `not_configured`. The check runs `SELECT 1` with a 2-second timeout.

### `GET /api/v1/health/ready` — readiness

`200` when the database answers, `503` otherwise. Use for load-balancer and
deployment readiness probes.

```json
{ "status": "not_ready", "timestamp": "…", "database": { "status": "down", "latencyMs": 2001, "error": "TIMEOUT" } }
```

### Ingestion

`POST /api/v1/ingestion/papers[?dryRun=true]` and
`GET /api/v1/ingestion/jobs/:jobId[?includePayload=true]`. Both require the
`x-ingestion-key` header. The full format, outcomes and responses are in
[docs/ingestion-contract.md](docs/ingestion-contract.md).

### Error format

All errors share one shape:

```json
{
  "error": {
    "code": "NOT_FOUND",
    "message": "Route GET /api/v1/nope not found",
    "details": [],
    "requestId": "4d86f706-2a11-4b27-ba9c-619410de7f83"
  }
}
```

`details` appears only when relevant (e.g. validation errors).

| Status | Code                | When                                   |
| ------ | ------------------- | -------------------------------------- |
| 400    | `VALIDATION_ERROR`  | Request failed Zod validation          |
| 400    | `INVALID_JSON`      | Body is not valid JSON                 |
| 401    | `UNAUTHORIZED`      | Missing/invalid `x-ingestion-key`      |
| 404    | `NOT_FOUND`         | No such route / resource               |
| 409    | `PAPER_IDENTITY_CONFLICT` | A different paper already has this identity |
| 413    | `PAYLOAD_TOO_LARGE` | Body exceeds `JSON_BODY_LIMIT`         |
| 422    | `INGESTION_VALIDATION_FAILED` | Upload broke the contract or a data rule |
| 500    | `INTERNAL_ERROR`    | Unexpected error (details only in logs)|
| 503    | `DATABASE_UNAVAILABLE`, `INGESTION_NOT_CONFIGURED`, `TRANSACTION_TIMEOUT` | Service cannot process the upload now |

## Roadmap

0. ✅ Student auth, persistent learning records and student web app (local MVP)

1. ✅ Backend foundation
2. ✅ Database foundation (migrations applied to Neon)
3. ✅ Historical question-paper ingestion (implemented and unit-tested; not yet run against a database)
4. ML topic forecasting
5. RAG retrieval (pgvector)
6. Gemini mock-exam generation
