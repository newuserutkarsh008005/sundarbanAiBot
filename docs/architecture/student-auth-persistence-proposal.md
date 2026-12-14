# Proposal — Student Authentication & Persistent Learning Tracking

**Status: PROPOSAL ONLY — nothing implemented.** No change to `prisma/schema.prisma`, no migration
created or applied, no database connection, no account created, no dependency installed.
Review SQL: [`proposed-migration-student-learning.review.sql`](./proposed-migration-student-learning.review.sql)
(NOT APPLIED, deliberately outside `prisma/migrations/`).

**Revision (after the migration-readiness review, decisions R1–R9).** This document and the review
SQL were updated together: lockout safeguards and atomic rate limiting (§1.4), the database-side
integrity block (§2.3), migration steps (§3), reassessment ordering and history rules (§6.3),
idempotency re-reads (§6.5), the owner-bypass limitation and the **unresolved retention / erasure
production blocker** (§7), and verification cases (§9). `prisma/schema.prisma` is unchanged.

Scope: MAD1 Quiz 1 learning module (`/api/v1/learning/mad1/quiz-1`), which today keeps learner
state in an in-memory `Map` keyed by a **client-chosen** `learnerId`. This proposal replaces that
with authenticated students and PostgreSQL persistence, without touching the question bank,
ingestion pipeline, prediction API / EWMA champion, frozen baseline v1, snapshots, the corrections
log and its hash chain, or the PROPOSED concept/resource mappings.

All emails in this document are placeholders (`student@example.edu`).

---

## 0. Summary of recommendations

| Area | Recommendation |
|---|---|
| Identity | `students.id` UUID v7 (internal, never derived from email); `institutional_email` unique, stored normalised (trim + lower-case), login identifier only |
| Passwords | Argon2id (m = 64 MiB, t = 3, p = 1), PHC string, stored in a separate 1:1 `student_credentials` table |
| Sessions | Opaque server-side sessions: 256-bit random token in a `__Host-` cookie (HttpOnly, Secure, SameSite=Strict, Path=/); DB keeps only SHA-256 of it; idle 2 h / absolute 12 h; revocable |
| CSRF | SameSite=Strict **plus** Origin allow-list **plus** per-session `X-CSRF-Token` on unsafe methods |
| Onboarding | No public registration. Admin CLI provisions accounts with a one-time random temporary password and `must_change_password = true` |
| Rate limiting | Postgres-backed (`login_attempts`, keyed HMACs — no raw email/IP stored): per-account and per-IP windows, temporary lock, always the same generic error |
| Persistence | New additive tables (13) + 9 enums. Six history tables append-only via triggers (attempts, submissions, activity, generated items, resource activity, practice-session items); practice sessions and reassessments undeletable with guarded transitions; TRUNCATE refused on all eight; cross-student links refused by triggers (§2.3) |
| Mappings | **Not** imported into the DB. Concepts/resources/mappings stay file-based and PROPOSED; student rows store text keys + `data_snapshot` hash |
| Identity in requests | Student id comes **only** from the session. New routes `/me/...`; any `studentId`/`email`/`learnerId` in a body is rejected by `.strict()` schemas |
| DB down | Learning-for-students routes return `503 LEARNING_STORE_UNAVAILABLE`; no in-memory fallback in any environment where the DB store is selected |

---

## 1. Recommended authentication architecture

### 1.1 Why server-side sessions (not JWT)
- **Revocation is immediate.** Logout, password change, deactivation and admin revocation all take
  effect on the next request. A JWT stays valid until it expires unless you also keep a denylist,
  which is a session table under another name.
- **Nothing sensitive reaches the client.** The cookie value is a random token with no meaning.
- **One trust root.** The browser and API share an origin (or a reverse proxy makes them same-site),
  so a cookie works. A non-browser client could send the same opaque token as `Authorization: Bearer`
  later; that is out of scope and not proposed.

### 1.2 Components
```
src/modules/auth/
  password.js        hashPassword / verifyPassword / needsRehash  (Argon2id; dummy-hash for unknown users)
  tokens.js          randomToken() (32 bytes, base64url), sha256Hex(), hmacKey()
  cookies.js         parse Cookie header; serialise __Host- cookie (no cookie-parser dependency)
  auth.repository.js students, credentials, sessions, login_attempts (Prisma)
  auth.service.js    login, logout, changePassword, resolveSession, rate-limit decisions
  auth.schema.js     zod: loginBody, changePasswordBody (.strict())
  auth.routes.js     /api/v1/auth/*
  index.js           createAuthModule({ prisma, config })
src/middleware/
  requireStudent.js        session cookie → req.student = { id, mustChangePassword } (never email)
  requirePasswordCurrent.js 403 PASSWORD_CHANGE_REQUIRED unless password already changed
  requireCsrf.js           unsafe methods: Origin allow-list + X-CSRF-Token match
scripts/
  students-provision.js    admin CLI (see §5.5)
```

### 1.3 Password hashing
- **Algorithm:** Argon2id, PHC-encoded (`$argon2id$v=19$m=65536,t=3,p=1$<salt>$<hash>`), 16-byte
  random salt, 32-byte output. These settings are at or above the OWASP minimum (m = 19 MiB, t = 2).
  Benchmark on the deployment host and aim for about 100–300 ms. `needsRehash()` upgrades the
  parameters silently on the next successful login.
- **Library: decision D2.**
  - **(a) Recommended:** the `argon2` npm package. It is mature, has prebuilt binaries, and does
    PHC encoding and constant-time verify. It is a new dependency and needs approval.
  - **(b) Alternative:** the built-in `node:crypto.argon2` in Node ≥ 24.7. The local runtime is
    v24.11.1. It adds no dependency, but the API is Stability 1 (experimental), we would write the
    PHC encoding ourselves, and `engines` would have to move from `>=20.12.0` to `>=24.7.0`.
- **DB guard:** a CHECK constraint (`password_hash LIKE '$argon2id$%'`) means a plaintext value can
  never be stored, even by a buggy caller.
- **Password policy (NIST 800-63B style):**
  - length 12–128 characters (the upper bound stops very long inputs being used to tie up Argon2);
  - must not equal or contain the email's local part;
  - must differ from the current password;
  - no composition rules.

  A small bundled common-password list is optional (decision D9).

### 1.4 Login hardening
- Email is normalised with `trim().toLowerCase()` before lookup. The DB CHECK keeps stored values
  normalised.
- **Constant-time behaviour.** For an unknown or inactive account, verify against a fixed dummy
  Argon2id hash, so response time does not reveal whether the account exists.
- **One generic error** for every failure: `401 INVALID_CREDENTIALS`, "Invalid email or password".
  That covers an unknown email, a wrong password, an inactive account and a locked account.
- **Rate limits.** They run before any hash work and are stored in `login_attempts`, keyed by
  `HMAC-SHA256(AUTH_HMAC_SECRET, normalisedEmail)` and `HMAC(…, clientIp)`.

  | Key | Window | Limit | Effect |
  |---|---|---|---|
  | email key **+ IP key pair** (R1) | 15 min | 5 failures | further attempts for that email **from that IP** get the same 401 without verifying, until the window clears |
  | IP key | 15 min | 30 attempts | `429 TOO_MANY_REQUESTS` with `Retry-After` |
  | account | consecutive | 10 failures | `locked_until = now + 15 min` (soft lock; still the generic 401) |

  Because the store is Postgres, the limits hold across instances and restarts.

- **Lockout safeguards (R1, migration-readiness H6 — all three accepted).** Without them anyone
  who knows a student's email could keep that student locked out indefinitely.
  1. **A failure while already locked does not extend the lock.** While `locked_until > now()` the
     password is not verified and `failed_login_count` / `locked_until` are not touched; only a
     `login_attempts` row (`succeeded = false`) is written.
  2. **The counter resets to 0 when the lock is applied** (and on a successful login), so the next
     lock needs another 10 consecutive failures after the 15 minutes expire.
  3. **The email window is counted per (email key, IP key) pair**, not per email alone, so failures
     from one IP never block the real student logging in from another. The existing
     `(email_key, created_at)` index serves this query (filter on `ip_key`); no new index (R7).
- **Atomic check-and-record (R2, M5).** Concurrent requests for the same email could each read
  "4 failures" and all proceed. The whole check → verify → record sequence for one login runs in
  **one transaction** that first takes a transaction-scoped advisory lock on the email key:

  ```sql
  BEGIN;
  SELECT pg_advisory_xact_lock(hashtextextended($email_key, 0));   -- released at COMMIT/ROLLBACK
  -- 1. count failures for (email_key, ip_key) and for ip_key in the window; read credentials
  -- 2. if not limited and not locked: Argon2id verify (dummy hash for unknown/inactive)
  -- 3. INSERT INTO login_attempts (…, succeeded) …;
  -- 4. on failure, for a real, unlocked account:
  UPDATE student_credentials
     SET failed_login_count = CASE WHEN failed_login_count + 1 >= 10 THEN 0
                                   ELSE failed_login_count + 1 END,
         locked_until       = CASE WHEN failed_login_count + 1 >= 10
                                   THEN now() + interval '15 minutes'
                                   ELSE locked_until END,
         updated_at         = now()
   WHERE student_id = $1
     AND (locked_until IS NULL OR locked_until <= now());          -- safeguard 1
  --    on success: SET failed_login_count = 0, locked_until = NULL     -- safeguard 2
  COMMIT;
  ```

  - `pg_advisory_xact_lock` (not the session-level `pg_advisory_lock`) is safe behind pgbouncer
    transaction pooling: it can never outlive the transaction or leak to another client.
  - The lock is taken for unknown emails too (same key derivation), so timing does not reveal
    whether the account exists.
  - Cost: one pooled connection is held for the duration of the Argon2 verify (~tens of ms).
    Concurrent logins for **different** emails do not wait on each other; only same-email
    requests serialise, which is the intent.
  - `hashtextextended` collisions only cause two unrelated emails to serialise briefly; they
    never merge counters (counting still uses the full 64-hex key).
  - The IP limit is counted inside the same transaction but is not under an IP lock; under heavy
    concurrency from one IP it can be exceeded by a few requests. Accepted: the per-pair and
    per-account limits are the security boundary, the IP limit is abuse damping.
- **Retention of `login_attempts` is not decided.** It is part of the R8 production blocker
  (§7 item 6). No pruning script is proposed.
- `req.ip` must be trustworthy. Add `TRUST_PROXY` config and set Express `trust proxy` explicitly
  for the deployment (decision D7).

### 1.5 Sessions & cookies
- On login, generate a 32-byte random token and a separate 32-byte CSRF token. Insert a
  `student_sessions` row holding `sha256(token)` and `sha256(csrf)`.
- Cookie: `__Host-aib_session=<token>; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=<absolute>`.
  The `__Host-` prefix forces Secure, Path=/ and no Domain attribute.
- The CSRF token goes back in the login JSON body and in `GET /auth/me`. The client sends it as
  `X-CSRF-Token`.
- **Expiry:**
  - **Idle:** 2 h. `last_seen_at` and `idle_expires_at` slide, but are written at most once per
    minute to limit writes.
  - **Absolute:** 12 h from login, with no extension.
- **Revocation sets `revoked_at` and `revoke_reason`:**
  - **LOGOUT:** the current session.
  - **PASSWORD_CHANGED:** all of the student's sessions; the current one is replaced by a fresh one.
  - **ACCOUNT_DEACTIVATED:** all of the student's sessions.
  - **ADMIN_REVOKED:** sessions revoked through the CLI.
- **Session fixation:** a new token is issued on every login and on every password change. Tokens
  are never accepted from a URL or a request body.
- **Local development over http:** `__Host-` and Secure need HTTPS. Browsers treat `localhost` as a
  secure context, so Secure cookies work on `http://localhost`. Provide `SESSION_COOKIE_INSECURE_DEV=true`,
  which is refused when `NODE_ENV=production`, only if a non-localhost dev host needs it (decision D8).

---

## 2. Proposed Prisma models and relationships

### 2.1 Entity overview
```
Student 1─1 StudentCredential
Student 1─* StudentSession
Student 1─* StudentAttemptSubmission 1─* StudentAttempt          (append-only)
Student 1─* StudentConceptProgress   (PK student_id+concept_key; derived cache)
Student 1─* PracticeSession 1─* PracticeSessionItem ─0..1→ GeneratedPracticeItem
Student 1─* Reassessment ─0..1→ Reassessment (supersedes)   ←0..1─ StudentAttemptSubmission
Student 1─* GeneratedPracticeItem                            (append-only)
Student 1─* StudentResourceActivity
Student 1─* StudentActivity                                  (append-only audit)
LoginAttempt                                                 (no FK; keyed HMACs)
```
Existing models (Subject … IngestionJob) are untouched and get no new relations.

### 2.2 Prisma schema additions (for review — NOT written to `schema.prisma`)
```prisma
enum SessionRevokeReason { LOGOUT PASSWORD_CHANGED ADMIN_REVOKED ACCOUNT_DEACTIVATED ROTATED }
enum AttemptPhase        { PRACTICE REASSESSMENT }
enum PracticeSessionStatus { OPEN COMPLETED ABANDONED }
enum ReassessmentStatus  { PENDING COMPLETED ARCHIVED }
enum ReassessmentOutcome { PASSED NOT_YET }
enum GeneratedItemSource { AI_GENERATED AUTHORED }
enum GeneratedItemType   { MCQ MSQ }
enum ResourceAction      { VIEWED OPENED_EXTERNAL MARKED_DONE }
enum StudentActivityType {
  LOGIN_SUCCEEDED LOGIN_FAILED LOGOUT PASSWORD_CHANGED SESSION_REVOKED ACCOUNT_LOCKED
  ATTEMPTS_SUBMITTED PRACTICE_STARTED REASSESSMENT_ASSIGNED REASSESSMENT_SUBMITTED
  GENERATED_ITEM_ADDED RESOURCE_VIEWED
}

model Student {
  id                 String    @id @default(uuid(7)) @db.Uuid
  institutionalEmail String    @unique @map("institutional_email") @db.VarChar(254) // normalised; CHECK in SQL
  isActive           Boolean   @default(true) @map("is_active")
  mustChangePassword Boolean   @default(true) @map("must_change_password")
  lastLoginAt        DateTime? @map("last_login_at") @db.Timestamptz(3)
  createdAt          DateTime  @default(now()) @map("created_at") @db.Timestamptz(3)
  updatedAt          DateTime  @updatedAt @map("updated_at") @db.Timestamptz(3)

  credential        StudentCredential?
  sessions          StudentSession[]
  submissions       StudentAttemptSubmission[]
  attempts          StudentAttempt[]
  conceptProgress   StudentConceptProgress[]
  practiceSessions  PracticeSession[]
  reassessments     Reassessment[]
  generatedItems    GeneratedPracticeItem[]
  resourceActivity  StudentResourceActivity[]
  activity          StudentActivity[]

  @@map("students")
}

model StudentCredential {
  studentId         String    @id @map("student_id") @db.Uuid
  passwordHash      String    @map("password_hash")                // Argon2id PHC; CHECK in SQL
  passwordChangedAt DateTime  @default(now()) @map("password_changed_at") @db.Timestamptz(3)
  failedLoginCount  Int       @default(0) @map("failed_login_count")
  lockedUntil       DateTime? @map("locked_until") @db.Timestamptz(3)
  createdAt         DateTime  @default(now()) @map("created_at") @db.Timestamptz(3)
  updatedAt         DateTime  @updatedAt @map("updated_at") @db.Timestamptz(3)
  student           Student   @relation(fields: [studentId], references: [id], onDelete: Cascade)

  @@map("student_credentials")
}

model StudentSession {
  id                String               @id @default(uuid(7)) @db.Uuid
  studentId         String               @map("student_id") @db.Uuid
  tokenHash         String               @unique @map("token_hash") @db.Char(64)
  csrfTokenHash     String               @map("csrf_token_hash") @db.Char(64)
  createdAt         DateTime             @default(now()) @map("created_at") @db.Timestamptz(3)
  lastSeenAt        DateTime             @default(now()) @map("last_seen_at") @db.Timestamptz(3)
  idleExpiresAt     DateTime             @map("idle_expires_at") @db.Timestamptz(3)
  absoluteExpiresAt DateTime             @map("absolute_expires_at") @db.Timestamptz(3)
  revokedAt         DateTime?            @map("revoked_at") @db.Timestamptz(3)
  revokeReason      SessionRevokeReason? @map("revoke_reason")
  userAgentHash     String?              @map("user_agent_hash") @db.Char(64)
  student           Student              @relation(fields: [studentId], references: [id], onDelete: Cascade)

  @@index([studentId, revokedAt])
  @@index([absoluteExpiresAt])
  @@map("student_sessions")
}

model LoginAttempt {
  id        String   @id @default(uuid(7)) @db.Uuid
  emailKey  String   @map("email_key") @db.Char(64)   // HMAC(secret, normalised email)
  ipKey     String   @map("ip_key") @db.Char(64)      // HMAC(secret, client IP)
  succeeded Boolean
  createdAt DateTime @default(now()) @map("created_at") @db.Timestamptz(3)

  @@index([emailKey, createdAt])
  @@index([ipKey, createdAt])
  @@map("login_attempts")
}

model StudentAttemptSubmission {
  id                String        @id @default(uuid(7)) @db.Uuid
  studentId         String        @map("student_id") @db.Uuid
  idempotencyKey    String?       @map("idempotency_key") @db.VarChar(64)
  requestHash       String        @map("request_hash") @db.Char(64)
  phase             AttemptPhase
  reassessmentId    String?       @unique @map("reassessment_id") @db.Uuid
  practiceSessionId String?       @map("practice_session_id") @db.Uuid
  baselineId        String        @map("baseline_id") @db.VarChar(64)
  dataSnapshot      String        @map("data_snapshot") @db.Char(64)
  submittedAt       DateTime      @default(now()) @map("submitted_at") @db.Timestamptz(3)
  student           Student          @relation(fields: [studentId], references: [id], onDelete: Restrict)
  reassessment      Reassessment?    @relation(fields: [reassessmentId], references: [id], onDelete: Restrict)
  practiceSession   PracticeSession? @relation(fields: [practiceSessionId], references: [id], onDelete: Restrict)
  attempts          StudentAttempt[]

  @@unique([studentId, idempotencyKey])
  @@index([studentId, submittedAt])
  @@map("student_attempt_submissions")
}

model StudentAttempt {
  id              String       @id @default(uuid(7)) @db.Uuid
  submissionId    String       @map("submission_id") @db.Uuid
  studentId       String       @map("student_id") @db.Uuid
  questionKey     String       @map("question_key") @db.VarChar(128)  // e.g. MAD1_QUIZ_1_2025-07-13_main#10
  phase           AttemptPhase
  fraction        Decimal      @db.Decimal(6, 5)
  awardedMarks    Decimal      @map("awarded_marks") @db.Decimal(8, 3)
  maxMarks        Decimal      @map("max_marks") @db.Decimal(8, 3)
  reportedCorrect Boolean?     @map("reported_correct")
  response        Json?
  recordedAt      DateTime     @default(now()) @map("recorded_at") @db.Timestamptz(3)
  submission      StudentAttemptSubmission @relation(fields: [submissionId], references: [id], onDelete: Restrict)
  student         Student                  @relation(fields: [studentId], references: [id], onDelete: Restrict)

  @@index([studentId, recordedAt])
  @@index([studentId, questionKey])
  @@index([submissionId])
  @@map("student_attempts")
}

model StudentConceptProgress {
  studentId            String    @map("student_id") @db.Uuid
  conceptKey           String    @map("concept_key") @db.VarChar(128)
  attemptCount         Int       @default(0) @map("attempt_count")
  practiceAccuracy     Decimal?  @map("practice_accuracy") @db.Decimal(6, 5)
  reassessmentAccuracy Decimal?  @map("reassessment_accuracy") @db.Decimal(6, 5)
  status               String    @db.VarChar(32)       // engine status string, e.g. foundation-gap
  isWeak               Boolean   @default(false) @map("is_weak")
  lastAttemptAt        DateTime? @map("last_attempt_at") @db.Timestamptz(3)
  dataSnapshot         String    @map("data_snapshot") @db.Char(64)
  computedAt           DateTime  @default(now()) @map("computed_at") @db.Timestamptz(3)
  student              Student   @relation(fields: [studentId], references: [id], onDelete: Cascade)

  @@id([studentId, conceptKey])
  @@map("student_concept_progress")
}

model PracticeSession {
  id              String                @id @default(uuid(7)) @db.Uuid
  studentId       String                @map("student_id") @db.Uuid
  conceptKey      String                @map("concept_key") @db.VarChar(128)
  status          PracticeSessionStatus @default(OPEN)
  diagnosisStatus String?               @map("diagnosis_status") @db.VarChar(32)
  ladderSize      Int                   @map("ladder_size")
  includeHoldout  Boolean               @default(false) @map("include_holdout")
  baselineId      String                @map("baseline_id") @db.VarChar(64)
  dataSnapshot    String                @map("data_snapshot") @db.Char(64)
  startedAt       DateTime              @default(now()) @map("started_at") @db.Timestamptz(3)
  endedAt         DateTime?             @map("ended_at") @db.Timestamptz(3)
  student         Student               @relation(fields: [studentId], references: [id], onDelete: Restrict)
  items           PracticeSessionItem[]
  submissions     StudentAttemptSubmission[]

  @@index([studentId, startedAt])
  @@map("practice_sessions")
}

model PracticeSessionItem {
  id                String  @id @default(uuid(7)) @db.Uuid
  practiceSessionId String  @map("practice_session_id") @db.Uuid
  position          Int
  questionKey       String? @map("question_key") @db.VarChar(128)    // exactly one of these two (CHECK)
  generatedItemId   String? @map("generated_item_id") @db.Uuid
  level             String? @db.VarChar(16)
  practiceSession   PracticeSession        @relation(fields: [practiceSessionId], references: [id], onDelete: Cascade)
  generatedItem     GeneratedPracticeItem? @relation(fields: [generatedItemId], references: [id], onDelete: Restrict)

  @@unique([practiceSessionId, position])
  @@map("practice_session_items")
}

model Reassessment {
  id                   String               @id @default(uuid(7)) @db.Uuid
  studentId            String               @map("student_id") @db.Uuid
  conceptKey           String               @map("concept_key") @db.VarChar(128)
  status               ReassessmentStatus   @default(PENDING)
  questionKeys         String[]             @map("question_keys") @db.VarChar(128)
  includeHoldout       Boolean              @default(false) @map("include_holdout")
  selectionRule        String               @map("selection_rule") @db.VarChar(32)  // e.g. "ladder-v1"
  baselineId           String               @map("baseline_id") @db.VarChar(64)
  dataSnapshot         String               @map("data_snapshot") @db.Char(64)
  supersedesId         String?              @unique @map("supersedes_id") @db.Uuid
  priorAccuracy        Decimal?             @map("prior_accuracy") @db.Decimal(6, 5)
  reassessmentAccuracy Decimal?             @map("reassessment_accuracy") @db.Decimal(6, 5)
  outcome              ReassessmentOutcome?
  assignedAt           DateTime             @default(now()) @map("assigned_at") @db.Timestamptz(3)
  completedAt          DateTime?            @map("completed_at") @db.Timestamptz(3)
  archivedAt           DateTime?            @map("archived_at") @db.Timestamptz(3)
  student              Student              @relation(fields: [studentId], references: [id], onDelete: Restrict)
  supersedes           Reassessment?        @relation("ReassessmentChain", fields: [supersedesId], references: [id], onDelete: Restrict)
  supersededBy         Reassessment?        @relation("ReassessmentChain")
  submission           StudentAttemptSubmission?

  // + hand-written partial unique index: (student_id, concept_key) WHERE status <> 'ARCHIVED'
  @@index([studentId, conceptKey, assignedAt])
  @@map("reassessments")
}

model GeneratedPracticeItem {
  id           String              @id @default(uuid(7)) @db.Uuid
  studentId    String              @map("student_id") @db.Uuid
  source       GeneratedItemSource                  // label derived from this; never stored
  generator    String              @db.VarChar(100)
  conceptKey   String              @map("concept_key") @db.VarChar(128)
  itemType     GeneratedItemType   @map("item_type")
  stem         String
  options      Json
  answer       Json
  explanation  String?
  grounding    Json
  dataSnapshot String              @map("data_snapshot") @db.Char(64)
  createdAt    DateTime            @default(now()) @map("created_at") @db.Timestamptz(3)
  student      Student             @relation(fields: [studentId], references: [id], onDelete: Restrict)
  sessionItems PracticeSessionItem[]

  @@index([studentId, conceptKey])
  @@map("generated_practice_items")
}

model StudentResourceActivity {
  id          String         @id @default(uuid(7)) @db.Uuid
  studentId   String         @map("student_id") @db.Uuid
  conceptKey  String         @map("concept_key") @db.VarChar(128)
  resourceKey String         @map("resource_key") @db.VarChar(128)
  action      ResourceAction
  occurredAt  DateTime       @default(now()) @map("occurred_at") @db.Timestamptz(3)
  student     Student        @relation(fields: [studentId], references: [id], onDelete: Restrict)

  @@index([studentId, occurredAt])
  @@map("student_resource_activity")
}

model StudentActivity {
  id         String              @id @default(uuid(7)) @db.Uuid
  studentId  String              @map("student_id") @db.Uuid
  type       StudentActivityType
  requestId  String?             @map("request_id") @db.VarChar(64)
  metadata   Json                @default("{}")    // never passwords, hashes, tokens or raw email
  occurredAt DateTime            @default(now()) @map("occurred_at") @db.Timestamptz(3)
  student    Student             @relation(fields: [studentId], references: [id], onDelete: Restrict)

  @@index([studentId, occurredAt])
  @@map("student_activity")
}
```

### 2.3 Uniqueness, indexes, cascades

| Table | Uniqueness | Main indexes | On student delete |
|---|---|---|---|
| students | `institutional_email` | — | — |
| student_credentials | PK = student_id (1:1) | — | CASCADE |
| student_sessions | `token_hash` | (student_id, revoked_at), (absolute_expires_at) | CASCADE |
| login_attempts | — | (email_key, created_at), (ip_key, created_at); no `created_at`-only index for pruning (deferred, R7) | n/a (no FK) |
| student_attempt_submissions | (student_id, idempotency_key); `reassessment_id` | (student_id, submitted_at) | RESTRICT |
| student_attempts | — | (student_id, recorded_at), (student_id, question_key), (submission_id) | RESTRICT |
| student_concept_progress | PK (student_id, concept_key) | — | CASCADE (derived) |
| practice_sessions | — | (student_id, started_at) | RESTRICT |
| practice_session_items | (practice_session_id, position) | — | via session: CASCADE (declared, but never runs: sessions are undeletable, R4) |
| reassessments | **partial** (student_id, concept_key) WHERE status ≠ ARCHIVED; `supersedes_id` | (student_id, concept_key, assigned_at) | RESTRICT |
| generated_practice_items | — | (student_id, concept_key) | RESTRICT |
| student_resource_activity | — | (student_id, occurred_at) | RESTRICT |
| student_activity | — | (student_id, occurred_at) | RESTRICT |

**Why RESTRICT on learning history:**
- "Never delete existing data." Deactivation (`is_active = false`, with every session revoked) is
  the normal off-boarding.
- A hard delete is not possible today. Any erasure procedure is an **unresolved production
  blocker** that needs a separate decision (§7 item 6, R8).

**Database integrity block (hand-added after the Prisma-generated SQL; review SQL sections A–H).**
7 trigger functions, 20 triggers, 14 added CHECK constraints (plus the 2 CHECKs and the partial
unique index already in the generated part). Every refusal uses a fixed SQLSTATE: `23001`
(restrict_violation) for delete/update/truncate of history, `23514` (check_violation) for an
invalid link or transition.

| # | Object | Tables | Rule |
|---|---|---|---|
| A | `forbid_update_delete()` as `<table>_no_truncate_trg` (BEFORE TRUNCATE, statement) | student_attempts, student_attempt_submissions, student_activity, generated_practice_items, student_resource_activity, practice_session_items, practice_sessions, reassessments | TRUNCATE refused (row triggers do not fire on TRUNCATE — H1). Also refuses `TRUNCATE students CASCADE` |
| B | `forbid_update_delete()` as `<table>_append_only_trg` (BEFORE UPDATE OR DELETE, row) | the first six above (incl. student_resource_activity — R3, practice_session_items — R4) | every UPDATE and DELETE refused |
| C | `*_chk` CHECKs | login_attempts, student_sessions, student_attempt_submissions, reassessments, student_concept_progress, practice_sessions, practice_session_items, student_activity | hex keys, timestamp order, ranges [0,1], no NULL in `question_keys`, no self-supersede, OPEN ⇔ `ended_at IS NULL`, REASSESSMENT submissions carry no practice session, metadata is a JSON object |
| D | `student_attempt_submissions_same_owner` (BEFORE INSERT) | student_attempt_submissions | a set `reassessment_id` must be the **same student's PENDING** reassessment (R6); a set `practice_session_id` must be the same student's session |
| D | `student_attempts_same_owner` (BEFORE INSERT) | student_attempts | submission exists, same student and phase; for a reassessment submission the reassessment is still PENDING and `question_key = ANY(question_keys)` |
| E | `practice_session_items_same_owner` (BEFORE INSERT) | practice_session_items | session exists and is OPEN; a `generated_item_id` must belong to the session's student |
| E | `practice_sessions_guard` (BEFORE UPDATE OR DELETE) | practice_sessions | DELETE refused (R4); identity / configuration columns frozen; a COMPLETED or ABANDONED session is immutable |
| E | `reassessments_supersedes_valid` (AFTER INSERT, so unique-index conflicts surface first as 23505/P2002) | reassessments | a non-null `supersedes_id` must be an ARCHIVED row of the same student and concept; a NULL one is allowed only for the first row of that student × concept (linear chain) |
| F | `reassessments_lifecycle_guard` (BEFORE UPDATE OR DELETE) | reassessments | DELETE refused; id, owner, concept, question set, selection inputs, `supersedes_id`, `assigned_at` frozen; only PENDING → COMPLETED → ARCHIVED; ARCHIVED rows immutable; outcome / accuracies / `completed_at` frozen once COMPLETED; PENDING → COMPLETED requires a submission referencing it (R6) |

Consequences, checked in the review SQL section G:
- **Reassessment history cannot be rewritten, deleted or re-pointed.** No DELETE or TRUNCATE; no
  change of owner, concept, questions or `supersedes_id`; a new row can only point at an archived
  row of the same chain, and `supersedes_id` is unique, so each row is superseded at most once.
- **No cross-student links.** Every insert that links two rows (attempt → submission,
  submission → reassessment / practice session, practice item → generated item) is checked
  against the referenced row's `student_id` inside the database, so even a buggy service cannot
  attach student A's generated item or reassessment to student B.
- **Primary keys of referenced rows are effectively immutable** (L1, intended): every FK is
  `ON UPDATE CASCADE`, and the cascaded child UPDATE is refused by the triggers above.
- **Firing order is never significant**: at most one BEFORE trigger fires per table and event.
  BEFORE triggers run before CHECK and unique checks, so tests assert the SQLSTATE, not the
  message.
- **Owner bypass (R9):** the table owner can still disable these triggers; see §7 item 5.

### 2.4 Models deliberately **not** created: LearningConcept, LearningResource, QuestionConceptMapping
Recommendation: **defer** them (decision D4).
- **They would duplicate the reviewed files.** The source of truth today is
  `academic-data/MAD1/QUIZ_1/concept-map-draft/` (taxonomy v3 draft, mapping draft and batches,
  resources v1). Two copies drift apart.
- **They would imply approval.** Every mapping is PROPOSED. Rows in a production table read as
  approved data. The rule is not to approve mappings silently.
- **Nothing needs referential integrity on them yet.** Student rows store `concept_key`,
  `question_key` and `resource_key` as text, plus `baseline_id` and `data_snapshot` (SHA-256 over
  the exact input files loaded). Anything derived can always be traced to the exact mapping version
  that produced it.
- **Later phase (optional, needs separate approval):**
  - import the data as versioned, read-only tables with `review_status` defaulting to `PROPOSED`,
    plus `taxonomy_version`;
  - approval would happen only through the existing review workflow, never during import.

`question_key` is the baseline text key (`<paperId>#<number>`), **not** an FK to `questions.id`.
MAD1 Quiz 1 papers are not necessarily ingested into the DB, and the learning module reads
baseline v1. A nullable `question_id` FK can be added later once ingestion covers these papers.

---

## 3. Proposed migration SQL
See [`proposed-migration-student-learning.review.sql`](./proposed-migration-student-learning.review.sql).

**What it does:**
- Purely additive: 9 `CREATE TYPE`, 13 `CREATE TABLE`, indexes, FKs, then the hand-written
  integrity block of §2.3: 7 trigger functions, 20 triggers and 14 `ADD CONSTRAINT … CHECK`.
- Section G of the file documents trigger interactions, transaction ordering and concurrency;
  section H holds verification SQL (V1–V11) as **commented, never-executed text**.
- It uses no `ALTER` or `DROP` on existing objects and needs no extension (CITEXT is not used:
  emails are normalised and enforced by CHECK).

**How the real migration would be produced after approval:**
1. Edit `schema.prisma` with §2.2.
2. `npm run db:validate:offline`.
3. `prisma migrate dev --create-only` against the **Neon dev branch** (neon-guard verified).
4. Append the hand-written block: the partial unique index
   `reassessments_one_current_per_concept_key`, the CHECK constraints Prisma cannot express, and
   the trigger functions and triggers (review SQL sections A–F), unchanged.
5. Diff against the review file: the generated part must match byte-for-byte except for
   comments, and the hand-written block must be present in full.
5a. **Drift guard (M10, unverified until a shadow database is used).** Prisma does not model the
   partial index, the triggers or the added CHECKs. Every later `migrate dev --create-only` output
   must be checked by hand (or by a CI grep) for `DROP INDEX "reassessments_one_current_per_concept_key"`,
   any `DROP TRIGGER`, `DROP FUNCTION` or `DROP CONSTRAINT …_chk`; such a migration must not be
   applied as generated.
6. Apply to the dev branch only, run the integration tests, then ask separately before
   `migrate deploy` to main.

---

## 4. API design

Base for auth: `/api/v1/auth`. Base for learning: `/api/v1/learning/mad1/quiz-1`. All JSON.

**Errors** use the existing `AppError` shape:
```json
{ "error": { "code": "...", "message": "...", "requestId": "..." } }
```

**Unsafe methods (POST)** under `/me/...` and `/auth/*`, except `/auth/login`, require
`X-CSRF-Token` and an allowed `Origin`.

### 4.1 Auth
**POST `/auth/login`** (public, rate-limited)
```http
POST /api/v1/auth/login
Content-Type: application/json

{ "email": "student@example.edu", "password": "<redacted>" }
```
`200 OK`:
```http
Set-Cookie: __Host-aib_session=<opaque>; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=43200
```
```json
{ "student": { "id": "0193f0c2-…", "mustChangePassword": true },
  "csrfToken": "<opaque>", "session": { "idleExpiresAt": "…", "absoluteExpiresAt": "…" } }
```
Failure responses:
- `401 INVALID_CREDENTIALS`: always "Invalid email or password".
- `429 TOO_MANY_REQUESTS`: with a `Retry-After` header.
- `400 VALIDATION_ERROR`: malformed body; the message never repeats the submitted values.
- `503 AUTH_STORE_UNAVAILABLE`: the database is unreachable.

**POST `/auth/logout`** (session + CSRF). Returns `204`, revokes the current session, and clears the
cookie (`Max-Age=0`). It is idempotent: without a valid session it still returns `204` and clears
the cookie.

**POST `/auth/password`** (session + CSRF; allowed while `mustChangePassword` is true)
```json
{ "currentPassword": "<redacted>", "newPassword": "<redacted>" }
```
`200` sets a new cookie, revokes all other sessions, and sets `mustChangePassword = false`:
```json
{ "student": { "id": "0193f0c2-…", "mustChangePassword": false }, "csrfToken": "<new>" }
```
Failure responses:
- `401 INVALID_CREDENTIALS`: wrong current password. These failures count toward the rate limits.
- `400 WEAK_PASSWORD`: the response lists the rule names only.
- `400 PASSWORD_REUSED`.

**GET `/auth/me`** (session)
```json
{ "student": { "id": "0193f0c2-…", "mustChangePassword": false, "lastLoginAt": "…" },
  "csrfToken": "<current>" }
```
The email is not returned by default (decision D10). The client already knows it.

### 4.2 Learning — authenticated `/me` routes
Request and response bodies stay as they are today. The only difference is that identity comes
from the session. Responses drop `learnerId`. Ids keep their current public prefixes
(`rea-<uuid>`, `gen-<uuid>`), which map to the DB UUID, so clients see the same id shape.

| Method & path | Body / query | Notes |
|---|---|---|
| POST `/me/attempts` | `{ attempts:[{questionId, awardedMarks｜correct}] }` + optional header `Idempotency-Key` | one transaction |
| GET `/me/weaknesses` | — | |
| GET `/me/practice` | `?conceptId&ladderSize&includeHoldout` | may create a reassessment (§6.3) |
| POST `/me/reassessment` | `{ conceptId, attempts }` | row lock |
| POST `/me/reassessment/new` | `{ conceptId, includeHoldout? }` | explicit; 409 while pending |
| GET `/me/progress` | — | |
| POST `/me/generated-items` | `{ item }` | label derived from `source` |
| GET `/me/generated-items` | — | |
| POST `/me/resources/:resourceKey/views` *(new)* | `{ conceptId, action? }` | resource activity |
| GET `/me/history` *(new)* | `?before&limit≤100` | paged attempts + reassessment history |

Unchanged and public, since they hold no personal data: `GET /concept-predictions`,
`GET /concepts` and `GET /concepts/:conceptId/resources`. Decision D5 is whether to put these
behind authentication too.

Example, `POST /me/reassessment`:
```json
// request
{ "conceptId": "c.w01.performance",
  "attempts": [ { "questionId": "MAD1_QUIZ_1_2025-07-13_main#10", "correct": true } ] }
// 200
{ "conceptId": "c.w01.performance", "reassessmentId": "rea-0193f0c4-…",
  "priorAccuracy": 0.4, "reassessmentAccuracy": 1, "outcome": "passed", "nextStep": "…" }
```
Error codes stay as they are: `NO_REASSESSMENT`, `REASSESSMENT_PENDING`, `REASSESSMENT_COMPLETED`,
`REASSESSMENT_MISMATCH`, `NO_REASSESSMENT_AVAILABLE`, `UNKNOWN_QUESTION` and `LIMIT_EXCEEDED`.
New codes:
- `401 AUTH_REQUIRED`
- `403 PASSWORD_CHANGE_REQUIRED`
- `403 CSRF_REJECTED`
- `409 IDEMPOTENCY_CONFLICT`: same key, different body.
- `503 LEARNING_STORE_UNAVAILABLE`

**Body hygiene.** Every body schema stays `.strict()`. A body carrying `studentId`, `learnerId`,
`email` or `userId` is rejected with `400` and is never used. An explicit test covers this.

### 4.3 Legacy `/learners/:learnerId/...` routes (decision D6)
Recommended:
- **Production:** not mounted, so the routes return `404`.
- **Development and tests:** mounted only when `LEARNING_ANONYMOUS_DEV=true` and
  `NODE_ENV !== 'production'`, backed by the existing in-memory store and clearly marked
  `experimental-anonymous`. They never read or write the DB.

This keeps the 25 existing route tests and `verify8.mjs` valid without weakening them. New
`/me` tests are added alongside.

---

## 5. Authentication & authorization flow

### 5.1 Request pipeline
```
requestId → requestLogger (redacts Cookie, Authorization, X-CSRF-Token, password fields)
→ express.json({ limit: '64kb' })
→ /api/v1/auth/login                  : rateLimit → authService.login
→ /api/v1/auth/{logout,password,me}   : requireStudent → (unsafe) requireCsrf → handler
→ /api/v1/learning/.../me/*           : requireStudent → requirePasswordCurrent → (unsafe) requireCsrf → handler
→ errorHandler
```

### 5.2 `requireStudent`
1. Read `__Host-aib_session` from the Cookie header. If it is missing, return `401 AUTH_REQUIRED`.
2. Compute `sha256(token)` and run
   `SELECT s.*, st.is_active, st.must_change_password FROM student_sessions s JOIN students st …`
   `WHERE token_hash = $1`.
3. Reject with `401 AUTH_REQUIRED` and clear the cookie if any of these hold: no row,
   `revoked_at` is set, `now > idle_expires_at`, `now > absolute_expires_at`, or `!is_active`.
   The response is the same in every case.
4. Slide the idle expiry if more than 60 s have passed since `last_seen_at`.
5. Set `req.student = Object.freeze({ id, mustChangePassword, sessionId })`. That is the only
   identity downstream code ever sees.

If the database is unreachable, return `503 AUTH_STORE_UNAVAILABLE`. That is fail-closed, never
"treat as anonymous".

### 5.3 Login sequence
```
validate body → normalise email → rate-limit check (email_key, ip_key)
→ find student+credential by email (single query)
→ verify(password, hash ?? DUMMY_HASH)          // always runs Argon2
   (all of the above and the failure record run in ONE transaction under
    pg_advisory_xact_lock(hashtextextended(email_key, 0)) — §1.4, R2)
→ if rate-limited: no verify, record failure only, 401 / 429
→ if locked (locked_until > now): no verify, record failure only (lock NOT extended — R1), 401 generic
→ if !ok or !active: record failure (login_attempts; failed_login_count++ or, at 10, lock + reset to 0 — R1), 401 generic
→ same tx: create session, reset failed_login_count = 0 and locked_until = NULL, set last_login_at,
  insert login_attempts(succeeded), activity LOGIN_SUCCEEDED
→ optional rehash if params outdated
→ Set-Cookie, 200
```

### 5.4 Password change
```
requireStudent → requireCsrf → validate (policy) → verify current (Argon2)
→ tx: update hash + password_changed_at, must_change_password=false,
       revoke ALL sessions of student (PASSWORD_CHANGED), create new session, activity PASSWORD_CHANGED
→ Set-Cookie (new), 200
```

### 5.5 Admin provisioning (no public registration)
`node scripts/students-provision.js --emails-file <path>`, with `--deactivate <email>` and
`--revoke-sessions <email>` as further options.
- It refuses to run unless neon-guard verifies the target branch. Main needs an explicit
  `--allow-main` flag together with the existing explicit-authorisation mechanism.
- For each email it normalises the address, creates the Student and Credential rows with a
  20-character random temporary password, and sets `must_change_password = true`.
- Temporary passwords are written once to a new file outside the repo with mode `0600`
  (default `~/aib-provisioning-<timestamp>.txt`). They are never sent to stdout or the logs. The
  admin hands them over through the institution's channel and then deletes the file.
- Decision D3: temporary password (recommended; needs no email infrastructure) or one-time invite
  token with a set-password page.
- **No account is created as part of this proposal.** The credentials that were shared earlier in
  chat are treated as compromised. They must not be used as a temporary password or appear in any
  file.

### 5.6 Authorization model
- Every authenticated learning endpoint calls the repository with `studentId = req.student.id`.
- Every repository method takes `studentId` as its **first required parameter** and includes it in
  every `WHERE` clause. Example: `findCurrentReassessment(studentId, conceptKey)`, never
  `findReassessment(id)` on its own.
- An id coming from a client (a reassessment id or a generated item id) is always looked up
  together with `studentId`. If it belongs to someone else, the response is `404`, identical to
  "does not exist".
- No admin endpoints over HTTP in this phase. Admin actions go through the CLI only.

---

## 6. Persistent learning-data architecture

### 6.1 Layers
```
learning.routes.js      (HTTP; studentId from req.student only)
learning.service.js     (async; unchanged business rules; engine stays pure)
learning.repository.js  (NEW, Prisma; all SQL/tx; studentId-scoped)
learning.store.js       (EXISTING in-memory store; same async interface; tests + anonymous dev only)
learning.engine.js      (UNCHANGED pure functions: resolveAttempt, analyseWeaknesses, buildPracticePlan, …)
learning.data.js        (+ computes dataSnapshot = sha256 over the loaded input files; otherwise unchanged)
```
The repository and the in-memory store implement the same interface:
`recordSubmission`, `listAttempts`, `getCurrentReassessment`, `assignReassessment`,
`completeReassessment`, `archiveAndReassign`, `listReassessmentHistory`, `addGeneratedItem`,
`listGeneratedItems`, `recordResourceActivity`, `upsertConceptProgress` and `listHistory`.
The service is written against that interface, so the business rules can be tested against both.

### 6.2 Progress and weaknesses
The engine keeps computing diagnosis from the **attempt history plus the current data files**,
exactly as it does now. `student_concept_progress` is a cache. It is refreshed inside the attempt
transaction and is fully recomputable from `student_attempts`, so it is never treated as the source
of truth. When `data_snapshot` changes (for example after an approved mapping change), cache rows
with an older snapshot are recomputed lazily on read.

### 6.3 Deterministic reassessment assignment rules (DB-backed, same semantics as now)
1. **At most one current reassessment per student and concept.** "Current" means PENDING or
   COMPLETED. The partial unique index enforces this.
2. **Selection is a pure function.** The existing `buildPracticePlan` takes
   (data snapshot, conceptId, set of attempted question keys, includeHoldout). Its ordering is
   level, then weight, then examDate, then questionId, with no randomness.
   `selection_rule = "ladder-v1"` is stored so a future rule change can be versioned.
3. **Holdout:** 2026 holdout papers are excluded unless `includeHoldout=true`. The flag is stored on
   the row.
4. **`GET /me/practice` never replaces an assignment.** An existing current assignment is returned
   unchanged. If none exists, one is created. When two requests race, one insert wins on the unique
   index. The loser's INSERT fails with 23505 (`P2002`), which aborts its transaction, so it
   re-reads the winner's row **in a new transaction** and returns it (R5). Both callers get the
   same assignment. The supersedes trigger is AFTER INSERT, so the loser always sees `P2002`, never
   the trigger's 23514.
5. **The question set is frozen at assignment.** It is stored in `question_keys` with
   `data_snapshot` and never re-derived. A later mapping change does not alter an assignment that
   already exists.
6. **Submission (`POST /me/reassessment`)**, in one transaction:
   - lock the current row with `SELECT … FOR UPDATE`;
   - return 409 `NO_REASSESSMENT` if there is no row, or `REASSESSMENT_COMPLETED` if it is already
     completed;
   - return 400 `REASSESSMENT_MISMATCH` for any question outside `question_keys`;
   - otherwise insert the submission (the unique `reassessment_id` makes a double submit
     impossible) and the attempts;
   - set status COMPLETED with the outcome, prior and reassessment accuracy, and `completed_at`.

   **The database enforces this order (R6).** A submission whose `reassessment_id` is not a
   PENDING reassessment of the same student is refused (`student_attempt_submissions_same_owner`).
   A reassessment-phase attempt must use a question in that row's `question_keys`
   (`student_attempts_same_owner`). PENDING → COMPLETED is refused unless the submission row
   already exists (`reassessments_lifecycle_guard`). Once COMPLETED, the outcome, accuracies and
   `completed_at` cannot change.
7. **A new reassessment only comes from `POST /me/reassessment/new`**, in one transaction:
   - lock the current row;
   - return 409 `REASSESSMENT_PENDING` if it is pending;
   - otherwise **first** archive it (ARCHIVED, `archived_at`), **then** insert a new PENDING row
     with `supersedes_id` pointing to the old one (R5). The order is required: the partial unique
     index is not deferrable, so inserting before archiving would conflict with the row being
     replaced;
   - exclude every question the student has attempted;
   - return 409 `NO_REASSESSMENT_AVAILABLE` if too few questions are left.

   **Race (READ COMMITTED).** The loser blocks on `FOR UPDATE`. When the winner commits, the
   loser's re-check finds the row ARCHIVED and returns **0 rows**. The winner's replacement is not
   in that statement's snapshot. The application treats 0 rows as "changed underneath". Its next
   statement takes a fresh snapshot, re-reads the current row, sees the winner's PENDING row and
   returns 409 `REASSESSMENT_PENDING` without inserting. If an insert happens anyway, it fails
   with 23505 (`P2002`) on the partial index or on `supersedes_id`. The application then re-reads
   in a new transaction and returns the same 409.
8. **History is immutable in the database (H3, H4).** The archived rows plus the `supersedes`
   chain form the full reassessment history:
   - reassessments cannot be deleted or truncated;
   - assignment and provenance columns (`student_id`, `concept_key`, `question_keys`,
     `supersedes_id`, `assigned_at` and the rest) never change;
   - the only allowed transitions are PENDING → COMPLETED → ARCHIVED, and an ARCHIVED row is
     frozen;
   - a non-null `supersedes_id` must point to an ARCHIVED row of the same student and concept,
     and is unique, so the chain cannot fork;
   - only the first row of a student × concept may have a NULL `supersedes_id`, so history is
     one **linear chain**. This rule needs your confirmation (see Decisions, R5 note);
   - re-pointing is impossible because `supersedes_id` is immutable.

   The only bypass is the table owner disabling triggers (R9, §7 item 5).

### 6.4 Provenance labels
- Generated and authored items store `source` (`AI_GENERATED` or `AUTHORED`) and `generator`.
- The label is **never stored**. `generatedItemLabel(source)` derives it on every response,
  exactly as it does today.
- An append-only trigger means `source` cannot be changed after insert.
- Past-paper items keep their current provenance, taken from the baseline. Mapped concept and
  resource links stay labelled **PROPOSED** in every response, as they are now.

### 6.5 Attempts, transactions and idempotency
- `POST /me/attempts` runs in one Prisma interactive transaction (READ COMMITTED):
  1. insert the `student_attempt_submissions` row (`request_hash` = SHA-256 of the canonical body,
     `baseline_id`, `data_snapshot`);
  2. insert all attempt rows in one batch;
  3. upsert the affected `student_concept_progress` rows;
  4. insert a `student_activity` row.
- **Validation runs before the transaction.** `resolveAttempt` checks for unknown questions and
  for marks above the maximum, so a bad item rejects the whole batch with no partial write.
  This matches the current behaviour.
- **Idempotency.** With an `Idempotency-Key`:
  - a repeat with the same body returns the original result and writes nothing new;
  - a repeat with a different body returns `409 IDEMPOTENCY_CONFLICT`.

  Without the key, every POST appends. That is the current behaviour, and the key is optional
  (decision D11).

  **Concurrent repeat (M6).** Two requests with the same key race on the unique
  `(student_id, idempotency_key)` index. The loser's INSERT fails with 23505 (`P2002`), which
  aborts its transaction. It then re-reads the stored submission **in a new transaction** and
  compares `request_hash`. If the hashes match, it returns the original result. If they differ, it
  returns `409 IDEMPOTENCY_CONFLICT`.
- **Practice sessions (R4, H5, M7).**
  - The ladder items are inserted when the session is created, while it is OPEN. A trigger
    refuses items for a session that is not OPEN, or that link another student's generated item.
  - `practice_session_items` is append-only.
  - Sessions are never deleted or truncated. While OPEN, only `status` (→ COMPLETED or
    ABANDONED), `diagnosis_status` and `ended_at` may change. A closed session is frozen.
  - The declared `onDelete: Cascade` on items therefore never runs.
- **Caps.** The existing per-learner caps become per-student limits checked in the transaction:
  2000 attempts and 200 generated items. They return `409 LIMIT_EXCEEDED`. The limit values are
  open to revision (decision D12).
- **Neon pooling.** Use the pooled `DATABASE_URL` with `pgbouncer=true`. Prisma interactive
  transactions are compatible with transaction pooling. Set the transaction timeout to 10 s.

### 6.6 Database-unavailable behaviour
- `createApp` gets the learning repository only when `getPrisma()` returns a client.
- **Production:** `DATABASE_URL` is already required, so a missing database is a startup error.
- **When the DB is unreachable at runtime**, Prisma reports `P1001`, `P1002`, `P1008` or `P1017`,
  or the pool times out. The repository maps these to `503 LEARNING_STORE_UNAVAILABLE` (or
  `AUTH_STORE_UNAVAILABLE`) with `Retry-After: 5`. There is **no fallback** to memory.
- **Development without a DB:** the `/me` routes return `503 LEARNING_STORE_UNAVAILABLE` with
  message "student persistence not configured". The anonymous in-memory routes exist only when
  explicitly enabled (D6) and are clearly separate.
- `/health` reports `learningStore: "ok" | "unavailable" | "not_configured"`.

---

## 7. Data isolation & security strategy

1. **Identity source:** only the session cookie. Request bodies, query strings and paths never name
   a student. `.strict()` zod schemas reject `studentId`, `learnerId`, `email` and `userId`.
2. **Repository scoping:** `studentId` is a required first argument in every method and in every
   `WHERE`. A lint-style unit test greps `learning.repository.js` for Prisma calls on student tables
   that lack `studentId` in `where`.

   **Database integrity backstop (§2.3, SQL section D–E).** Triggers refuse any row that links
   one student's record to another student's record:
   - a submission → reassessment or practice session;
   - an attempt → submission;
   - a practice-session item → generated item.

   So a repository bug cannot attach student A's generated items or reassessments to student B.
   Triggers protect **writes** only. **Reads** are isolated by the session-derived `studentId` in
   every `WHERE`, and an object owned by another student returns 404. RLS (point 3) stays
   deferred (D13).
3. **Postgres Row-Level Security (decision D13, optional, later).** Defence in depth: set the
   `app.student_id` setting per transaction and add RLS policies on the student tables. This is
   not proposed for phase 1 because it complicates pooled connections. The repository scoping
   above is the primary control.
4. **Secrets and configuration** (all from the environment, never committed):
   - `AUTH_HMAC_SECRET` (≥ 32 bytes);
   - `SESSION_IDLE_MINUTES`, `SESSION_ABSOLUTE_HOURS`;
   - `AUTH_ALLOWED_ORIGINS`, `TRUST_PROXY`, `ARGON2_MEMORY_KIB`, `ARGON2_TIME_COST`.

   `env.js` validates them and refuses weak or missing values in production.
5. **Logging:**
   - the request logger redacts `cookie`, `authorization`, `x-csrf-token`, `set-cookie` and any body
     key matching `/pass(word)?|token|secret/i`;
   - login failures are logged as `{ requestId, emailKey: first 8 hex of HMAC }`, never the email;
   - password hashes are never selected outside `auth.repository.verifyCredential`, which uses an
     explicit `select`;
   - `student_activity.metadata` is built from allow-listed fields only.

   **Known limitation: trigger bypass by the table owner (R9, accepted temporarily).** The
   application connects as the database owner. That role can run `ALTER TABLE … DISABLE TRIGGER`
   or set `session_replication_role = replica`, which skips every append-only and integrity
   trigger. CHECK constraints and unique indexes still apply. The triggers protect against
   application bugs, not against a compromised owner credential. Removing the limitation needs a
   separate non-owner application role with only DML grants. That is a later, separately approved
   change. Until then, the owner credential is a high-value secret.
6. **Retention and erasure: UNRESOLVED PRODUCTION BLOCKER (decision D14, R8).** No retention
   period or erasure procedure is decided or proposed here. The schema can be migrated without
   one, but **real student data must not go into production until a separate decision settles
   it**. Open questions only:
   - how long `student_sessions` rows (expired and revoked) and `login_attempts` rows are kept,
     and who runs the cleanup;
   - how long attempts, activity, reassessments and practice data are kept. There is no
     course-end date in the schema to measure from;
   - how erasure on request works when history tables are append-only and undeletable: a
     separate privileged role, a reviewed trigger-disabling procedure, or pseudonymisation
     instead of deletion;
   - the order of deletes across the RESTRICT foreign keys, and whether one transaction is
     enough;
   - whether and where an erasure record is kept, and what it may contain;
   - whether `login_attempts` (HMAC keys only) counts as linked personal data, and whether
     `AUTH_HMAC_SECRET` rotation matters for that;
   - how Neon point-in-time-restore history and branch copies are treated after erasure.

   Until it is decided, nothing deletes student data, and no maintenance or erasure script is
   written.
7. **Transport and headers:**
   - HTTPS only in production, with `Strict-Transport-Security` set at the proxy;
   - `Cache-Control: no-store` on `/auth/*` and `/me/*`;
   - JSON body limit 64 KB.
8. **PDF watermark PII:** unaffected. No data from `academic-data` is copied into student tables
   except question, concept and resource keys.
9. **Exposed credentials:** credentials pasted earlier in chat are treated as compromised. They are
   not reproduced, stored or used anywhere. The real account is provisioned later by the CLI with a
   fresh random temporary password that must be changed at first login.

---

## 8. Migration & rollout plan from in-memory storage
The in-memory store has no data worth migrating: it is lost on every restart and keyed by
self-chosen ids. **Nothing is imported**, and the plan is a cut-over with feature flags.

| Phase | Work | Gate |
|---|---|---|
| 0 | This proposal | **your approval** |
| 1 | Dependency (D2); `schema.prisma` additions; `db:validate:offline`; create-only migration + hand-written block | approval for schema edit |
| 2 | Apply migration to **Neon dev branch** (`neon:verify` first) | **explicit approval to apply** |
| 3 | `auth` module, middleware, provisioning CLI; unit tests with fakes (no DB) | `npm test` green |
| 4 | Learning repository + async service; `/me` routes; legacy routes behind `LEARNING_ANONYMOUS_DEV` | `npm test` 178+ still green; new tests green |
| 5 | Integration tests on dev branch (isolation, concurrency, restart persistence, auth failures) | `npm run test:integration` green; pre-existing row checksums unchanged |
| 6 | Provision test accounts on dev branch only (placeholders) | approval |
| 7 | `migrate deploy` to main, provision real accounts | **separate explicit approval** |
| 8 | Remove legacy anonymous routes in production builds (already unmounted); keep for tests | — |

Rollback:
- The migration is additive, so rollback means disabling the `/me` routes with a flag. No
  destructive down-migration is proposed.
- Dropping tables would be a separate approved operation, and only if they hold no student data.

---

## 9. Test plan & acceptance criteria

**Unit tests (no DB, run in `npm test`):**
- `auth.password`: the hash is Argon2id PHC; verify accepts the right password and rejects a wrong
  one; the dummy-hash path runs on an unknown user; `needsRehash`; policy rules (length, email
  part, reuse); a plaintext value is never returned.
- `auth.service` with a fake repository:
  - one generic error for an unknown email, a wrong password, an inactive account and a locked
    account;
  - per-email and per-IP limits, with 429 and `Retry-After`;
  - the lock threshold;
  - a session is created on success and the token is never stored raw;
  - idle and absolute expiry;
  - revocation on logout and on password change (all sessions);
  - `mustChangePassword` blocks the learning routes with 403 but allows `/auth/password` and
    `/auth/logout`.
- `auth.routes`:
  - the `Set-Cookie` attributes are exactly `HttpOnly; Secure; SameSite=Strict; Path=/` with the
    `__Host-` prefix;
  - unsafe requests without `X-CSRF-Token` or with a bad Origin get 403;
  - `Cache-Control: no-store`;
  - errors never echo the submitted email or password.
- **Log redaction:** capture the logger output during a login and a password change, then assert
  that no password, hash, token or email appears in it (regex `\S+@\S+` and the literal test
  password).
- **Body-identity rejection:** `studentId`, `learnerId` or `email` in any `/me` body returns 400.
- **The learning service against both store implementations** through the shared interface: all
  existing reassessment lifecycle tests run twice, once on the in-memory store and once on a fake
  repository.
- **DB down:** the repository throws a Prisma `P1001`, and the route returns
  `503 LEARNING_STORE_UNAVAILABLE`. It also asserts that nothing was written to the in-memory store.
- **The existing 178 tests and the 57 Python tests keep passing unchanged.** None is weakened or
  removed.

**Integration tests** (`tests/integration/learning-auth.itest.js`, Neon dev branch only, under
neon-guard, with a per-run prefix and pre-existing row checksums, as in `ingestion.itest.js`):

| # | Scenario | Acceptance |
|---|---|---|
| I1 | Cross-student isolation: A and B log in; A submits attempts and a reassessment | B's progress, weaknesses, history and generated items contain none of A's data; B using A's `reassessmentId` or generated id gets 404/400; a body `studentId` = A is rejected 400 |
| I2 | Concurrent attempts: 20 parallel `POST /me/attempts` for one student | exactly 20 submissions and all attempt rows, with no lost writes; progress cache equals a recomputation |
| I3 | Concurrent practice: 10 parallel `GET /me/practice?conceptId=X` | exactly one current reassessment row; all 10 responses show the same `reassessmentId` |
| I4 | Concurrent reassessment submit ×5 | one 200; four 409 `REASSESSMENT_COMPLETED`; one submission row |
| I5 | Concurrent `/reassessment/new` ×5 after completion | one new PENDING row, the old one ARCHIVED, the others 409 |
| I6 | Persistence across restarts | create the app, submit, close the app and the Prisma client, create a new app, log in again; history, progress and pending reassessment are identical |
| I7 | Idempotency | same key and same body gives the same response and one submission; same key and a different body gives 409 |
| I8 | Append-only (6 tables) | a direct `UPDATE`/`DELETE` on each of `student_attempt_submissions`, `student_attempts`, `student_activity`, `student_resource_activity`, `generated_practice_items` and `practice_session_items` (test-only raw query) fails with 23001 |
| I12 | TRUNCATE refused | `TRUNCATE` on each of the eight protected tables, and `TRUNCATE students CASCADE`, fail with 23001 |
| I13 | Reassessment history | delete of any reassessment fails; changing `supersedes_id`, `question_keys`, `student_id` or `concept_key` fails; ARCHIVED → anything fails; COMPLETED result columns are frozen; a second NULL-`supersedes_id` row for the same student × concept fails 23514 |
| I14 | Lifecycle ordering (R6) | a submission referencing a COMPLETED or ARCHIVED reassessment, or another student's, fails 23514; PENDING → COMPLETED without a submission fails 23514; a reassessment attempt outside `question_keys` fails |
| I15 | Cross-owner links | a submission → B's practice session, an attempt → B's submission, an item → B's generated item, all as A, fail 23514 |
| I16 | Practice sessions (R4) | delete fails; an item added to a COMPLETED session fails; a closed session cannot change |
| I17 | Login atomicity and lockout (R1, R2) | 20 parallel wrong-password logins for one email+IP: exactly 5 are verified, `failed_login_count` = 5, and the rest get the generic 401 without verify, so the pair limit is never overshot. 10 failures spread over 3 IPs lock the account exactly once and reset the count to 0. A request while locked does not change `locked_until`. Success resets the count. The real password from a fresh IP succeeds while another IP's pair is limited, but not while the account is locked |
| I18 | Race status codes (R5) | in the I3 and I5 races every loser gets 200 (same row) or 409, never 500 or a 23514 message |
| I9 | Auth failures | wrong password ×6 then 429/401 generic; expired session 401; revoked session after logout 401; old cookie after password change 401 |
| I10 | Password storage | `password_hash` starts `$argon2id$`; the test password appears in no column of any table |
| I11 | Cleanup | no student-data rows are deleted (append-only and undeletable tables); test students are deactivated, or the run uses a throwaway branch (D15); pre-existing checksums unchanged |

The database-level checks behind I8 and I12–I16 are written as never-executed text in section H
(V1–V11) of the review SQL. They are proposals to turn into tests, not results.

Note on I11: the append-only triggers block deleting test attempts. Integration runs therefore use
**dedicated test students that are deactivated, not deleted**. Alternatively, the tests run on a
throwaway Neon branch created per run (decision D15).

**Overall acceptance:**
- every criterion above holds;
- the existing test suites stay green;
- `\S+@\S+` finds no real email in repo files, only `example.edu` and `example.com` placeholders;
- `schema.prisma` validates;
- no change to the protected paths: mvp.py, analysis/, analysis-v3/, baseline/v1, json/,
  predictions/, predictor.py, src/modules/prediction/*, the corrections log and the concept-map
  files.

---

## 10. Files that would need modification (after approval)

**Modified:**
- `prisma/schema.prisma`: models and enums in §2.2.
- `package.json`: the `argon2` dependency (D2a), a `students:provision` script, and possibly an
  `engines` bump (D2b only).
- `src/config/env.js`: AUTH_* and SESSION_* settings, TRUST_PROXY, LEARNING_ANONYMOUS_DEV, plus
  production validation.
- `src/app.js`: `trust proxy`, auth module wiring, learning repository injection, no-store headers.
- `src/routes/index.js`: mount `/auth`; give the learning router its auth middleware.
- `src/middleware/requestLogger.js`: header and body redaction.
- `src/modules/learning/learning.service.js`: async, store/repository interface, dataSnapshot,
  idempotency.
- `src/modules/learning/learning.routes.js`: `/me/*` routes; legacy routes behind the flag.
- `src/modules/learning/learning.schema.js`: schemas for the `/me` routes (still `.strict()`),
  resource views, history paging.
- `src/modules/learning/learning.store.js`: same interface, made async-compatible; tests and
  anonymous dev only.
- `src/modules/learning/learning.data.js`: compute `dataSnapshot` (read-only; source files
  untouched).
- `src/modules/learning/index.js`: choose the repository or the store explicitly; no implicit
  fallback.
- `src/routes/health.routes.js`: `learningStore` status.
- `tests/learning.routes.test.js`: set `LEARNING_ANONYMOUS_DEV` in its setup. No assertion changes.
- `README.md` and `docs/`: auth, provisioning and the operations runbook.

**New:**
- `prisma/migrations/<timestamp>_student_auth_learning/migration.sql`, generated after approval.
- `src/modules/auth/{index,password,tokens,cookies,auth.repository,auth.service,auth.schema,auth.routes}.js`
- `src/middleware/{requireStudent,requirePasswordCurrent,requireCsrf}.js`
- `src/modules/learning/learning.repository.js`
- `scripts/students-provision.js`. No maintenance or pruning script until the retention decision
  (R8, §7 item 6) is made.
- Tests:
  - `tests/auth.password.test.js`
  - `tests/auth.service.test.js`
  - `tests/auth.routes.test.js`
  - `tests/learning.me.routes.test.js`
  - `tests/learning.repository.contract.test.js`
  - `tests/log-redaction.test.js`
  - `tests/integration/learning-auth.itest.js`

**Not modified:** the question bank, the ingestion module, the prediction module, the frozen
baseline, the snapshots, the corrections log and evidence, the concept-map draft files, all
academic-data sources, and the Python pipeline.

---

## Decisions needing your approval

| # | Decision | Recommendation |
|---|---|---|
| D1 | Separate `student_credentials` table vs `passwordHash` column on `students` (as in your brief) | separate table |
| D2 | Argon2id library: `argon2` npm (new dep) vs built-in `node:crypto.argon2` (experimental; engines → ≥24.7) | `argon2` npm |
| D3 | Onboarding: temp password file vs invite token | temp password, must change on first login |
| D4 | Defer LearningConcept / LearningResource / QuestionConceptMapping tables | defer; keep file-based + PROPOSED |
| D5 | Public read routes (concept-predictions, concepts, resources) stay public? | yes |
| D6 | Legacy `/learners/:id` routes: dev/test-only behind flag, unmounted in prod | yes |
| D7 | Deployment proxy topology / `TRUST_PROXY` value | needs your input |
| D8 | Session lifetimes (idle 2 h, absolute 12 h); SameSite Strict vs Lax | as proposed, Strict |
| D9 | Bundle a small common-password deny-list | optional; yes if small |
| D10 | `/auth/me` returns email? | no |
| D11 | Idempotency-Key optional vs required on attempt POST | optional |
| D12 | Per-student caps (2000 attempts, 200 generated items) | keep |
| D13 | Postgres RLS as a later defence-in-depth phase | later |
| D14 | Retention periods + erasure procedure | **PRODUCTION BLOCKER (R8)**: not decided; separate decision required (§7 item 6) |
| D15 | Integration tests: shared dev branch with deactivated test students vs throwaway branch per run | throwaway branch if Neon plan allows |

**Migration-readiness decisions (recorded, as you decided):**

| # | Decision | Where applied |
|---|---|---|
| R1 | All three lockout safeguards: no extension while locked; reset on lock and on success; email window per email+IP pair | §1.4, §5.3 (application code) |
| R2 | Transaction-scoped advisory lock for rate-limit atomicity | §1.4, §5.3 (application code) |
| R3 | `student_resource_activity` append-only | SQL (B) |
| R4 | Practice sessions undeletable; `practice_session_items` append-only | SQL (B), (E); §6.5 |
| R5 | P2002 handling with a new-transaction re-read; archive before insert | §6.3 rules 4 and 7; SQL (E) with the supersedes trigger AFTER INSERT |
| R6 | Submission must reference a PENDING reassessment; completion needs a submission | SQL (D), (F); §6.3 rule 6 |
| R7 | `login_attempts.created_at` index deferred | §1.4, §2.3 |
| R8 | Retention and erasure not decided; production blocker | §7 item 6, D14 |
| R9 | Owner trigger bypass accepted temporarily | §7 item 5 |

**Points that need your confirmation (introduced in this revision, not covered by R1–R9):**
- **Linear chain.** Only the first reassessment of a student × concept may have a NULL
  `supersedes_id`. Every later one must supersede the archived predecessor.
- **AFTER INSERT supersedes trigger.** It runs after the unique indexes, so race losers always get
  23505/P2002, as R5 requires.
