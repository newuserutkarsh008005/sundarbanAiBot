-- =============================================================================
--  Migration: student_auth_learning
--  Source: docs/architecture/proposed-migration-student-learning.review.sql
--  (reviewed text; R1–R9 applied). Generated Prisma body (verified identical in
--  content to `prisma migrate diff --from-url <live> --to-schema-datamodel`)
--  plus hand-written integrity sections (0) and A–F, copied unchanged.
--  Purely additive: creates new enums/tables/indexes/functions/triggers only.
--  No existing table, row, index, trigger or function is altered or dropped.
--  R8 (retention / erasure policy) remains UNRESOLVED — nothing here deletes data.
--  R9: the owner role can bypass triggers; accepted until a non-owner app role exists.
-- =============================================================================

-- Explicit transaction: the whole migration applies atomically or not at all.
BEGIN;


-- CreateEnum
CREATE TYPE "SessionRevokeReason" AS ENUM ('LOGOUT', 'PASSWORD_CHANGED', 'ADMIN_REVOKED', 'ACCOUNT_DEACTIVATED', 'ROTATED');

-- CreateEnum
CREATE TYPE "AttemptPhase" AS ENUM ('PRACTICE', 'REASSESSMENT');

-- CreateEnum
CREATE TYPE "PracticeSessionStatus" AS ENUM ('OPEN', 'COMPLETED', 'ABANDONED');

-- CreateEnum
CREATE TYPE "ReassessmentStatus" AS ENUM ('PENDING', 'COMPLETED', 'ARCHIVED');

-- CreateEnum
CREATE TYPE "ReassessmentOutcome" AS ENUM ('PASSED', 'NOT_YET');

-- CreateEnum
CREATE TYPE "GeneratedItemSource" AS ENUM ('AI_GENERATED', 'AUTHORED');

-- CreateEnum
CREATE TYPE "GeneratedItemType" AS ENUM ('MCQ', 'MSQ');

-- CreateEnum
CREATE TYPE "ResourceAction" AS ENUM ('VIEWED', 'OPENED_EXTERNAL', 'MARKED_DONE');

-- CreateEnum
CREATE TYPE "StudentActivityType" AS ENUM ('LOGIN_SUCCEEDED', 'LOGIN_FAILED', 'LOGOUT', 'PASSWORD_CHANGED', 'SESSION_REVOKED', 'ACCOUNT_LOCKED', 'ATTEMPTS_SUBMITTED', 'PRACTICE_STARTED', 'REASSESSMENT_ASSIGNED', 'REASSESSMENT_SUBMITTED', 'GENERATED_ITEM_ADDED', 'RESOURCE_VIEWED');

-- CreateTable
CREATE TABLE "students" (
    "id" UUID NOT NULL,
    "institutional_email" VARCHAR(254) NOT NULL,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "must_change_password" BOOLEAN NOT NULL DEFAULT true,
    "last_login_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "students_pkey" PRIMARY KEY ("id"),
    -- Stored already normalised (trimmed, lower-case) so the plain unique index is case-insensitive.
    CONSTRAINT "students_email_normalised_chk" CHECK ("institutional_email" = lower(btrim("institutional_email"))),
    CONSTRAINT "students_email_shape_chk" CHECK ("institutional_email" ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$')
);

-- CreateTable  (1:1 with students; keeps the hash out of every ordinary student query)
CREATE TABLE "student_credentials" (
    "student_id" UUID NOT NULL,
    "password_hash" TEXT NOT NULL,
    "password_changed_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "failed_login_count" INTEGER NOT NULL DEFAULT 0,
    "locked_until" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "student_credentials_pkey" PRIMARY KEY ("student_id"),
    -- Only PHC-format Argon2id hashes are accepted: plaintext can never be stored here by mistake.
    CONSTRAINT "student_credentials_argon2id_chk" CHECK ("password_hash" LIKE '$argon2id$%'),
    CONSTRAINT "student_credentials_failed_count_chk" CHECK ("failed_login_count" >= 0)
);

-- CreateTable  (opaque server-side sessions; only a SHA-256 of the cookie token is stored)
CREATE TABLE "student_sessions" (
    "id" UUID NOT NULL,
    "student_id" UUID NOT NULL,
    "token_hash" CHAR(64) NOT NULL,
    "csrf_token_hash" CHAR(64) NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_seen_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "idle_expires_at" TIMESTAMPTZ(3) NOT NULL,
    "absolute_expires_at" TIMESTAMPTZ(3) NOT NULL,
    "revoked_at" TIMESTAMPTZ(3),
    "revoke_reason" "SessionRevokeReason",
    "user_agent_hash" CHAR(64),

    CONSTRAINT "student_sessions_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "student_sessions_expiry_chk" CHECK ("idle_expires_at" <= "absolute_expires_at"),
    CONSTRAINT "student_sessions_revoke_chk" CHECK (("revoked_at" IS NULL) = ("revoke_reason" IS NULL))
);

-- CreateTable  (rate limiting; no raw email or IP stored — keyed HMACs only)
CREATE TABLE "login_attempts" (
    "id" UUID NOT NULL,
    "email_key" CHAR(64) NOT NULL,
    "ip_key" CHAR(64) NOT NULL,
    "succeeded" BOOLEAN NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "login_attempts_pkey" PRIMARY KEY ("id")
);

-- CreateTable  (one row per POST of attempts; carries idempotency + data snapshot)
CREATE TABLE "student_attempt_submissions" (
    "id" UUID NOT NULL,
    "student_id" UUID NOT NULL,
    "idempotency_key" VARCHAR(64),
    "request_hash" CHAR(64) NOT NULL,
    "phase" "AttemptPhase" NOT NULL,
    "reassessment_id" UUID,
    "practice_session_id" UUID,
    "baseline_id" VARCHAR(64) NOT NULL,
    "data_snapshot" CHAR(64) NOT NULL,
    "submitted_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "student_attempt_submissions_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "student_attempt_submissions_phase_chk" CHECK (("phase" = 'REASSESSMENT') = ("reassessment_id" IS NOT NULL))
);

-- CreateTable  (append-only attempt history)
CREATE TABLE "student_attempts" (
    "id" UUID NOT NULL,
    "submission_id" UUID NOT NULL,
    "student_id" UUID NOT NULL,
    "question_key" VARCHAR(128) NOT NULL,
    "phase" "AttemptPhase" NOT NULL,
    "fraction" DECIMAL(6,5) NOT NULL,
    "awarded_marks" DECIMAL(8,3) NOT NULL,
    "max_marks" DECIMAL(8,3) NOT NULL,
    "reported_correct" BOOLEAN,
    "response" JSONB,
    "recorded_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "student_attempts_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "student_attempts_fraction_chk" CHECK ("fraction" >= 0 AND "fraction" <= 1),
    CONSTRAINT "student_attempts_marks_chk" CHECK ("max_marks" > 0 AND "awarded_marks" >= 0 AND "awarded_marks" <= "max_marks")
);

-- CreateTable  (derived cache; always recomputable from student_attempts + current data files)
CREATE TABLE "student_concept_progress" (
    "student_id" UUID NOT NULL,
    "concept_key" VARCHAR(128) NOT NULL,
    "attempt_count" INTEGER NOT NULL DEFAULT 0,
    "practice_accuracy" DECIMAL(6,5),
    "reassessment_accuracy" DECIMAL(6,5),
    "status" VARCHAR(32) NOT NULL,
    "is_weak" BOOLEAN NOT NULL DEFAULT false,
    "last_attempt_at" TIMESTAMPTZ(3),
    "data_snapshot" CHAR(64) NOT NULL,
    "computed_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "student_concept_progress_pkey" PRIMARY KEY ("student_id", "concept_key")
);

-- CreateTable
CREATE TABLE "practice_sessions" (
    "id" UUID NOT NULL,
    "student_id" UUID NOT NULL,
    "concept_key" VARCHAR(128) NOT NULL,
    "status" "PracticeSessionStatus" NOT NULL DEFAULT 'OPEN',
    "diagnosis_status" VARCHAR(32),
    "ladder_size" INTEGER NOT NULL,
    "include_holdout" BOOLEAN NOT NULL DEFAULT false,
    "baseline_id" VARCHAR(64) NOT NULL,
    "data_snapshot" CHAR(64) NOT NULL,
    "started_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "ended_at" TIMESTAMPTZ(3),

    CONSTRAINT "practice_sessions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "practice_session_items" (
    "id" UUID NOT NULL,
    "practice_session_id" UUID NOT NULL,
    "position" INTEGER NOT NULL,
    "question_key" VARCHAR(128),
    "generated_item_id" UUID,
    "level" VARCHAR(16),

    CONSTRAINT "practice_session_items_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "practice_session_items_one_target_chk" CHECK (("question_key" IS NULL) <> ("generated_item_id" IS NULL))
);

-- CreateTable
CREATE TABLE "reassessments" (
    "id" UUID NOT NULL,
    "student_id" UUID NOT NULL,
    "concept_key" VARCHAR(128) NOT NULL,
    "status" "ReassessmentStatus" NOT NULL DEFAULT 'PENDING',
    "question_keys" VARCHAR(128)[] NOT NULL,
    "include_holdout" BOOLEAN NOT NULL DEFAULT false,
    "selection_rule" VARCHAR(32) NOT NULL,
    "baseline_id" VARCHAR(64) NOT NULL,
    "data_snapshot" CHAR(64) NOT NULL,
    "supersedes_id" UUID,
    "prior_accuracy" DECIMAL(6,5),
    "reassessment_accuracy" DECIMAL(6,5),
    "outcome" "ReassessmentOutcome",
    "assigned_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completed_at" TIMESTAMPTZ(3),
    "archived_at" TIMESTAMPTZ(3),

    CONSTRAINT "reassessments_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "reassessments_nonempty_chk" CHECK (cardinality("question_keys") > 0),
    CONSTRAINT "reassessments_lifecycle_chk" CHECK (
        ("status" = 'PENDING'   AND "completed_at" IS NULL     AND "outcome" IS NULL     AND "archived_at" IS NULL) OR
        ("status" = 'COMPLETED' AND "completed_at" IS NOT NULL AND "outcome" IS NOT NULL AND "archived_at" IS NULL) OR
        ("status" = 'ARCHIVED'  AND "completed_at" IS NOT NULL AND "outcome" IS NOT NULL AND "archived_at" IS NOT NULL)
    )
);

-- CreateTable  (label is never stored: derived from "source" on every response)
CREATE TABLE "generated_practice_items" (
    "id" UUID NOT NULL,
    "student_id" UUID NOT NULL,
    "source" "GeneratedItemSource" NOT NULL,
    "generator" VARCHAR(100) NOT NULL,
    "concept_key" VARCHAR(128) NOT NULL,
    "item_type" "GeneratedItemType" NOT NULL,
    "stem" TEXT NOT NULL,
    "options" JSONB NOT NULL,
    "answer" JSONB NOT NULL,
    "explanation" TEXT,
    "grounding" JSONB NOT NULL,
    "data_snapshot" CHAR(64) NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "generated_practice_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "student_resource_activity" (
    "id" UUID NOT NULL,
    "student_id" UUID NOT NULL,
    "concept_key" VARCHAR(128) NOT NULL,
    "resource_key" VARCHAR(128) NOT NULL,
    "action" "ResourceAction" NOT NULL,
    "occurred_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "student_resource_activity_pkey" PRIMARY KEY ("id")
);

-- CreateTable  (append-only audit trail; metadata must never contain passwords, hashes, tokens or raw email)
CREATE TABLE "student_activity" (
    "id" UUID NOT NULL,
    "student_id" UUID NOT NULL,
    "type" "StudentActivityType" NOT NULL,
    "request_id" VARCHAR(64),
    "metadata" JSONB NOT NULL DEFAULT '{}',
    "occurred_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "student_activity_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "students_institutional_email_key" ON "students"("institutional_email");

-- CreateIndex
CREATE UNIQUE INDEX "student_sessions_token_hash_key" ON "student_sessions"("token_hash");

-- CreateIndex
CREATE INDEX "student_sessions_student_id_revoked_at_idx" ON "student_sessions"("student_id", "revoked_at");

-- CreateIndex
CREATE INDEX "student_sessions_absolute_expires_at_idx" ON "student_sessions"("absolute_expires_at");

-- CreateIndex
CREATE INDEX "login_attempts_email_key_created_at_idx" ON "login_attempts"("email_key", "created_at");

-- CreateIndex
CREATE INDEX "login_attempts_ip_key_created_at_idx" ON "login_attempts"("ip_key", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "student_attempt_submissions_student_id_idempotency_key_key" ON "student_attempt_submissions"("student_id", "idempotency_key");

-- CreateIndex  (at most one reassessment submission per reassessment)
CREATE UNIQUE INDEX "student_attempt_submissions_reassessment_id_key" ON "student_attempt_submissions"("reassessment_id");

-- CreateIndex
CREATE INDEX "student_attempt_submissions_student_id_submitted_at_idx" ON "student_attempt_submissions"("student_id", "submitted_at");

-- CreateIndex
CREATE INDEX "student_attempts_student_id_recorded_at_idx" ON "student_attempts"("student_id", "recorded_at");

-- CreateIndex
CREATE INDEX "student_attempts_student_id_question_key_idx" ON "student_attempts"("student_id", "question_key");

-- CreateIndex
CREATE INDEX "student_attempts_submission_id_idx" ON "student_attempts"("submission_id");

-- CreateIndex
CREATE INDEX "practice_sessions_student_id_started_at_idx" ON "practice_sessions"("student_id", "started_at");

-- CreateIndex
CREATE UNIQUE INDEX "practice_session_items_practice_session_id_position_key" ON "practice_session_items"("practice_session_id", "position");

-- CreateIndex  (deterministic rule: at most ONE current — PENDING or COMPLETED — reassessment per student × concept.
--               Prisma cannot express partial indexes; this line is hand-added to the generated migration.)
CREATE UNIQUE INDEX "reassessments_one_current_per_concept_key" ON "reassessments"("student_id", "concept_key") WHERE "status" <> 'ARCHIVED';

-- CreateIndex
CREATE INDEX "reassessments_student_id_concept_key_assigned_at_idx" ON "reassessments"("student_id", "concept_key", "assigned_at");

-- CreateIndex
CREATE UNIQUE INDEX "reassessments_supersedes_id_key" ON "reassessments"("supersedes_id");

-- CreateIndex
CREATE INDEX "generated_practice_items_student_id_concept_key_idx" ON "generated_practice_items"("student_id", "concept_key");

-- CreateIndex
CREATE INDEX "student_resource_activity_student_id_occurred_at_idx" ON "student_resource_activity"("student_id", "occurred_at");

-- CreateIndex
CREATE INDEX "student_activity_student_id_occurred_at_idx" ON "student_activity"("student_id", "occurred_at");

-- AddForeignKey
ALTER TABLE "student_credentials" ADD CONSTRAINT "student_credentials_student_id_fkey" FOREIGN KEY ("student_id") REFERENCES "students"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "student_sessions" ADD CONSTRAINT "student_sessions_student_id_fkey" FOREIGN KEY ("student_id") REFERENCES "students"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey  (learning history is RESTRICT: a student with history cannot be hard-deleted by accident; deactivate instead)
ALTER TABLE "student_attempt_submissions" ADD CONSTRAINT "student_attempt_submissions_student_id_fkey" FOREIGN KEY ("student_id") REFERENCES "students"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "student_attempt_submissions" ADD CONSTRAINT "student_attempt_submissions_reassessment_id_fkey" FOREIGN KEY ("reassessment_id") REFERENCES "reassessments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "student_attempt_submissions" ADD CONSTRAINT "student_attempt_submissions_practice_session_id_fkey" FOREIGN KEY ("practice_session_id") REFERENCES "practice_sessions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "student_attempts" ADD CONSTRAINT "student_attempts_submission_id_fkey" FOREIGN KEY ("submission_id") REFERENCES "student_attempt_submissions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "student_attempts" ADD CONSTRAINT "student_attempts_student_id_fkey" FOREIGN KEY ("student_id") REFERENCES "students"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "student_concept_progress" ADD CONSTRAINT "student_concept_progress_student_id_fkey" FOREIGN KEY ("student_id") REFERENCES "students"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "practice_sessions" ADD CONSTRAINT "practice_sessions_student_id_fkey" FOREIGN KEY ("student_id") REFERENCES "students"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "practice_session_items" ADD CONSTRAINT "practice_session_items_practice_session_id_fkey" FOREIGN KEY ("practice_session_id") REFERENCES "practice_sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "practice_session_items" ADD CONSTRAINT "practice_session_items_generated_item_id_fkey" FOREIGN KEY ("generated_item_id") REFERENCES "generated_practice_items"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "reassessments" ADD CONSTRAINT "reassessments_student_id_fkey" FOREIGN KEY ("student_id") REFERENCES "students"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "reassessments" ADD CONSTRAINT "reassessments_supersedes_id_fkey" FOREIGN KEY ("supersedes_id") REFERENCES "reassessments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "generated_practice_items" ADD CONSTRAINT "generated_practice_items_student_id_fkey" FOREIGN KEY ("student_id") REFERENCES "students"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "student_resource_activity" ADD CONSTRAINT "student_resource_activity_student_id_fkey" FOREIGN KEY ("student_id") REFERENCES "students"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "student_activity" ADD CONSTRAINT "student_activity_student_id_fkey" FOREIGN KEY ("student_id") REFERENCES "students"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- =============================================================================
--  Hand-written additions (Prisma cannot express these; appended to the
--  generated migration exactly as below, same pattern as the existing
--  question_topics_same_subject_trg / questions_same_section_as_parent_trg).
--
--  Revised after the migration-readiness review (findings H1–H6, M1–M10;
--  decisions R1–R9, proposal §2.3 / Decisions table). Sections:
--    (0) shared refusal function
--    (A) TRUNCATE guards ............................................. H1
--    (B) append-only row triggers .............................. M7, M8, R3, R4
--    (C) CHECK constraints ........................ M4, M9, L4, H3 (self-link)
--    (D) submission / attempt guards ........................ M2, M3, R6
--    (E) practice-session, item and supersedes guards ..... H3, H4, H5, M7, R4
--    (F) reassessment lifecycle guard ............................ H2, L3, R5
--    (G) trigger-interaction and concurrency notes (comments only)
--    (H) verification SQL — commented out, NOT EXECUTED, proposed text only
--
--  Error codes raised (what tests should assert on — SQLSTATE, not message):
--    23001 restrict_violation  protected-history UPDATE / DELETE / TRUNCATE
--    23514 check_violation     CHECK constraints and cross-row guards
--    23505 unique_violation    the existing unique / partial-unique indexes
--
--  R9 LIMITATION: the table owner (today the single Neon application role) can
--  bypass every trigger below (ALTER TABLE … DISABLE TRIGGER, or
--  SET session_replication_role = replica). Accepted temporarily until a
--  separate non-owner application role is introduced (proposal §7 item 5).
-- =============================================================================

-- -----------------------------------------------------------------------------
-- (0) Shared refusal function. Used both by FOR EACH ROW (UPDATE/DELETE) and by
--     FOR EACH STATEMENT (TRUNCATE) triggers; it always raises, so its return
--     value is never used.
-- -----------------------------------------------------------------------------
CREATE FUNCTION "forbid_update_delete"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'table % is protected history (% refused)', TG_TABLE_NAME, TG_OP
        USING ERRCODE = 'restrict_violation';
END;
$$;

-- -----------------------------------------------------------------------------
-- (A) TRUNCATE guards (H1). Row-level triggers never fire on TRUNCATE, so every
--     protected table also gets a statement-level BEFORE TRUNCATE trigger.
--     TRUNCATE … CASCADE fires the trigger of every table it would cascade to,
--     so truncating "students" CASCADE is refused as well.
-- -----------------------------------------------------------------------------
CREATE TRIGGER "student_attempts_no_truncate_trg"
    BEFORE TRUNCATE ON "student_attempts"
    FOR EACH STATEMENT EXECUTE FUNCTION "forbid_update_delete"();

CREATE TRIGGER "student_attempt_submissions_no_truncate_trg"
    BEFORE TRUNCATE ON "student_attempt_submissions"
    FOR EACH STATEMENT EXECUTE FUNCTION "forbid_update_delete"();

CREATE TRIGGER "student_activity_no_truncate_trg"
    BEFORE TRUNCATE ON "student_activity"
    FOR EACH STATEMENT EXECUTE FUNCTION "forbid_update_delete"();

CREATE TRIGGER "generated_practice_items_no_truncate_trg"
    BEFORE TRUNCATE ON "generated_practice_items"
    FOR EACH STATEMENT EXECUTE FUNCTION "forbid_update_delete"();

CREATE TRIGGER "student_resource_activity_no_truncate_trg"
    BEFORE TRUNCATE ON "student_resource_activity"
    FOR EACH STATEMENT EXECUTE FUNCTION "forbid_update_delete"();

CREATE TRIGGER "practice_session_items_no_truncate_trg"
    BEFORE TRUNCATE ON "practice_session_items"
    FOR EACH STATEMENT EXECUTE FUNCTION "forbid_update_delete"();

CREATE TRIGGER "practice_sessions_no_truncate_trg"
    BEFORE TRUNCATE ON "practice_sessions"
    FOR EACH STATEMENT EXECUTE FUNCTION "forbid_update_delete"();

CREATE TRIGGER "reassessments_no_truncate_trg"
    BEFORE TRUNCATE ON "reassessments"
    FOR EACH STATEMENT EXECUTE FUNCTION "forbid_update_delete"();

-- -----------------------------------------------------------------------------
-- (B) Append-only row triggers. Attempt history, submissions, the audit trail,
--     generated items, resource activity (R3 / M8) and practice-session items
--     (R4 / M7) can never be updated or deleted. A future, separately approved
--     data-erasure procedure is an UNRESOLVED production blocker (R8, proposal §7 item 6).
-- -----------------------------------------------------------------------------
CREATE TRIGGER "student_attempts_append_only_trg"
    BEFORE UPDATE OR DELETE ON "student_attempts"
    FOR EACH ROW EXECUTE FUNCTION "forbid_update_delete"();

CREATE TRIGGER "student_attempt_submissions_append_only_trg"
    BEFORE UPDATE OR DELETE ON "student_attempt_submissions"
    FOR EACH ROW EXECUTE FUNCTION "forbid_update_delete"();

CREATE TRIGGER "student_activity_append_only_trg"
    BEFORE UPDATE OR DELETE ON "student_activity"
    FOR EACH ROW EXECUTE FUNCTION "forbid_update_delete"();

CREATE TRIGGER "generated_practice_items_append_only_trg"
    BEFORE UPDATE OR DELETE ON "generated_practice_items"
    FOR EACH ROW EXECUTE FUNCTION "forbid_update_delete"();

CREATE TRIGGER "student_resource_activity_append_only_trg"
    BEFORE UPDATE OR DELETE ON "student_resource_activity"
    FOR EACH ROW EXECUTE FUNCTION "forbid_update_delete"();

CREATE TRIGGER "practice_session_items_append_only_trg"
    BEFORE UPDATE OR DELETE ON "practice_session_items"
    FOR EACH ROW EXECUTE FUNCTION "forbid_update_delete"();

-- -----------------------------------------------------------------------------
-- (C) CHECK constraints (M4, M9, L4; H3 self-link). Added with ALTER TABLE so the
--     Prisma-generated CREATE TABLE statements above stay byte-comparable with
--     `prisma migrate dev --create-only` output.
--
--     Deliberately NOT added:
--       * a 12-hour cap on student_sessions: the D8 policy values stay in the
--         application config so they can change without a migration;
--       * JSON shape checks on generated_practice_items (options / answer /
--         grounding): their shapes are not yet specified;
--       * fraction = awarded_marks / max_marks (L2): decimal rounding makes an
--         equality CHECK fragile; the engine remains the single source.
--     Already present in the generated CREATE TABLE (kept, not duplicated):
--       reassessments_nonempty_chk and reassessments_lifecycle_chk (status <->
--       completed_at / outcome / archived_at consistency).
-- -----------------------------------------------------------------------------
ALTER TABLE "login_attempts"
    ADD CONSTRAINT "login_attempts_email_key_hex_chk" CHECK ("email_key" ~ '^[0-9a-f]{64}$'),
    ADD CONSTRAINT "login_attempts_ip_key_hex_chk"    CHECK ("ip_key" ~ '^[0-9a-f]{64}$');

ALTER TABLE "student_sessions"
    ADD CONSTRAINT "student_sessions_absolute_after_created_chk" CHECK ("absolute_expires_at" > "created_at");

-- M4: a REASSESSMENT submission can never also point at a practice session.
ALTER TABLE "student_attempt_submissions"
    ADD CONSTRAINT "student_attempt_submissions_reassessment_no_session_chk"
        CHECK (NOT ("phase" = 'REASSESSMENT' AND "practice_session_id" IS NOT NULL));

ALTER TABLE "reassessments"
    ADD CONSTRAINT "reassessments_not_self_chk"       CHECK ("supersedes_id" <> "id"),
    ADD CONSTRAINT "reassessments_keys_no_null_chk"   CHECK (array_position("question_keys", NULL) IS NULL),
    ADD CONSTRAINT "reassessments_accuracy_range_chk" CHECK (("prior_accuracy" IS NULL OR "prior_accuracy" BETWEEN 0 AND 1)
                                                        AND ("reassessment_accuracy" IS NULL OR "reassessment_accuracy" BETWEEN 0 AND 1)),
    ADD CONSTRAINT "reassessments_timestamps_chk"     CHECK (("completed_at" IS NULL OR "completed_at" >= "assigned_at")
                                                        AND ("archived_at" IS NULL OR "archived_at" >= "completed_at"));

ALTER TABLE "student_concept_progress"
    ADD CONSTRAINT "student_concept_progress_count_chk"    CHECK ("attempt_count" >= 0),
    ADD CONSTRAINT "student_concept_progress_accuracy_chk" CHECK (("practice_accuracy" IS NULL OR "practice_accuracy" BETWEEN 0 AND 1)
                                                             AND ("reassessment_accuracy" IS NULL OR "reassessment_accuracy" BETWEEN 0 AND 1));

ALTER TABLE "practice_sessions"
    ADD CONSTRAINT "practice_sessions_ladder_size_chk" CHECK ("ladder_size" > 0),
    ADD CONSTRAINT "practice_sessions_ended_chk"       CHECK ((("status" = 'OPEN') = ("ended_at" IS NULL))
                                                         AND ("ended_at" IS NULL OR "ended_at" >= "started_at"));

ALTER TABLE "practice_session_items"
    ADD CONSTRAINT "practice_session_items_position_chk" CHECK ("position" >= 0);

ALTER TABLE "student_activity"
    ADD CONSTRAINT "student_activity_metadata_object_chk" CHECK (jsonb_typeof("metadata") = 'object');

-- -----------------------------------------------------------------------------
-- (D) Submission and attempt guards (M2, M3, R6).
--
--     FOR SHARE in a trigger: if another transaction holds the referenced row
--     FOR UPDATE / is updating it, this waits; on its commit READ COMMITTED
--     re-checks the WHERE clause against the new row version (EvalPlanQual), so
--     a reassessment that has just become COMPLETED yields NOT FOUND and the
--     insert is refused. A FOR UPDATE lock taken earlier by the SAME transaction
--     (the §6.3 rule 6 flow) does not conflict with it.
-- -----------------------------------------------------------------------------
CREATE FUNCTION "student_attempt_submissions_same_owner"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NEW."reassessment_id" IS NOT NULL THEN
        -- R6 / M2: only a PENDING reassessment of this same student can be submitted.
        PERFORM 1 FROM "reassessments" r
         WHERE r."id" = NEW."reassessment_id"
           AND r."student_id" = NEW."student_id"
           AND r."status" = 'PENDING'
           FOR SHARE;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'reassessment is not a pending reassessment of this student'
                USING ERRCODE = 'check_violation';
        END IF;
    END IF;
    IF NEW."practice_session_id" IS NOT NULL THEN
        PERFORM 1 FROM "practice_sessions" p
         WHERE p."id" = NEW."practice_session_id"
           AND p."student_id" = NEW."student_id"
           FOR SHARE;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'practice session belongs to another student'
                USING ERRCODE = 'check_violation';
        END IF;
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER "student_attempt_submissions_same_owner_trg"
    BEFORE INSERT ON "student_attempt_submissions"
    FOR EACH ROW EXECUTE FUNCTION "student_attempt_submissions_same_owner"();

CREATE FUNCTION "student_attempts_same_owner"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    s_student UUID;
    s_phase   "AttemptPhase";
    s_reass   UUID;
BEGIN
    SELECT s."student_id", s."phase", s."reassessment_id"
      INTO s_student, s_phase, s_reass
      FROM "student_attempt_submissions" s
     WHERE s."id" = NEW."submission_id";
    IF NOT FOUND OR s_student <> NEW."student_id" OR s_phase <> NEW."phase" THEN
        RAISE EXCEPTION 'attempt owner/phase does not match its submission'
            USING ERRCODE = 'check_violation';
    END IF;
    IF s_reass IS NOT NULL THEN
        -- M3: a reassessment attempt must be for one of the assigned question keys,
        -- and the reassessment must still be PENDING (no attempts after completion).
        PERFORM 1 FROM "reassessments" r
         WHERE r."id" = s_reass
           AND r."status" = 'PENDING'
           AND NEW."question_key" = ANY (r."question_keys")
           FOR SHARE;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'attempt question is not part of a pending reassessment'
                USING ERRCODE = 'check_violation';
        END IF;
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER "student_attempts_same_owner_trg"
    BEFORE INSERT ON "student_attempts"
    FOR EACH ROW EXECUTE FUNCTION "student_attempts_same_owner"();

-- -----------------------------------------------------------------------------
-- (E) Practice-session, item and supersedes guards (H3, H4, H5, M7, R4).
-- -----------------------------------------------------------------------------

-- H4: an item may only be added to an OPEN session, and a generated item must belong
-- to the session's own student (no student can see another student's generated items).
CREATE FUNCTION "practice_session_items_same_owner"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    p_student UUID;
BEGIN
    SELECT p."student_id" INTO p_student
      FROM "practice_sessions" p
     WHERE p."id" = NEW."practice_session_id"
       AND p."status" = 'OPEN'
       FOR SHARE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'practice session is missing or not OPEN'
            USING ERRCODE = 'check_violation';
    END IF;
    IF NEW."generated_item_id" IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM "generated_practice_items" g
         WHERE g."id" = NEW."generated_item_id" AND g."student_id" = p_student) THEN
        RAISE EXCEPTION 'generated item belongs to another student'
            USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER "practice_session_items_same_owner_trg"
    BEFORE INSERT ON "practice_session_items"
    FOR EACH ROW EXECUTE FUNCTION "practice_session_items_same_owner"();

-- H5 / M7 / R4: practice sessions are never deleted; owner, concept and provenance
-- are frozen; a closed session (COMPLETED / ABANDONED) is fully immutable. While
-- OPEN only status (-> COMPLETED | ABANDONED), diagnosis_status and ended_at change.
CREATE FUNCTION "practice_sessions_guard"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'practice sessions are never deleted' USING ERRCODE = 'restrict_violation';
    END IF;
    IF NEW."id"              IS DISTINCT FROM OLD."id"
    OR NEW."student_id"      IS DISTINCT FROM OLD."student_id"
    OR NEW."concept_key"     IS DISTINCT FROM OLD."concept_key"
    OR NEW."ladder_size"     IS DISTINCT FROM OLD."ladder_size"
    OR NEW."include_holdout" IS DISTINCT FROM OLD."include_holdout"
    OR NEW."baseline_id"     IS DISTINCT FROM OLD."baseline_id"
    OR NEW."data_snapshot"   IS DISTINCT FROM OLD."data_snapshot"
    OR NEW."started_at"      IS DISTINCT FROM OLD."started_at" THEN
        RAISE EXCEPTION 'practice session identity/provenance is immutable' USING ERRCODE = 'check_violation';
    END IF;
    IF OLD."status" <> 'OPEN' AND NEW IS DISTINCT FROM OLD THEN
        RAISE EXCEPTION 'closed practice session (%) is immutable', OLD."status" USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER "practice_sessions_guard_trg"
    BEFORE UPDATE OR DELETE ON "practice_sessions"
    FOR EACH ROW EXECUTE FUNCTION "practice_sessions_guard"();

-- H3: supersedes_id must point at an ARCHIVED reassessment of the same student and
-- concept; a reassessment without supersedes_id may only be the FIRST one for that
-- student x concept, so the history is one linear chain. Together with the UNIQUE
-- index on supersedes_id (no two successors) and the partial unique index (at most
-- one non-archived row), the chain cannot fork, loop or be re-pointed.
-- AFTER INSERT (not BEFORE) on purpose: the row is checked after the unique
-- indexes, so a concurrent duplicate always fails with 23505 on
-- reassessments_one_current_per_concept_key (Prisma P2002, the conflict the
-- application handles — R5) and never with this trigger's 23514. An AFTER ROW
-- trigger sees the new row itself, hence "id <> NEW.id"; raising still aborts
-- the INSERT.
CREATE FUNCTION "reassessments_supersedes_valid"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NEW."supersedes_id" IS NOT NULL THEN
        PERFORM 1 FROM "reassessments" r
         WHERE r."id" = NEW."supersedes_id"
           AND r."student_id" = NEW."student_id"
           AND r."concept_key" = NEW."concept_key"
           AND r."status" = 'ARCHIVED'
           FOR SHARE;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'supersedes_id must reference an ARCHIVED reassessment of the same student and concept'
                USING ERRCODE = 'check_violation';
        END IF;
    ELSIF EXISTS (SELECT 1 FROM "reassessments" r
                   WHERE r."student_id" = NEW."student_id" AND r."concept_key" = NEW."concept_key"
                     AND r."id" <> NEW."id") THEN
        RAISE EXCEPTION 'a later reassessment must set supersedes_id (history is a single chain)'
            USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER "reassessments_supersedes_valid_trg"
    AFTER INSERT ON "reassessments"
    FOR EACH ROW EXECUTE FUNCTION "reassessments_supersedes_valid"();

-- -----------------------------------------------------------------------------
-- (F) Reassessment lifecycle guard (H2, L3, R5, R6). One-way PENDING -> COMPLETED ->
--     ARCHIVED; never deleted; assignment and provenance frozen from INSERT; results
--     frozen from COMPLETED; ARCHIVED rows fully immutable. Completion requires the
--     submission row (R6): the app inserts it first in the same transaction.
-- -----------------------------------------------------------------------------
CREATE FUNCTION "reassessments_lifecycle_guard"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'reassessments are never deleted' USING ERRCODE = 'restrict_violation';
    END IF;
    IF NEW."id"              IS DISTINCT FROM OLD."id"
    OR NEW."student_id"      IS DISTINCT FROM OLD."student_id"
    OR NEW."concept_key"     IS DISTINCT FROM OLD."concept_key"
    OR NEW."question_keys"   IS DISTINCT FROM OLD."question_keys"
    OR NEW."include_holdout" IS DISTINCT FROM OLD."include_holdout"
    OR NEW."selection_rule"  IS DISTINCT FROM OLD."selection_rule"
    OR NEW."baseline_id"     IS DISTINCT FROM OLD."baseline_id"
    OR NEW."data_snapshot"   IS DISTINCT FROM OLD."data_snapshot"
    OR NEW."supersedes_id"   IS DISTINCT FROM OLD."supersedes_id"
    OR NEW."assigned_at"     IS DISTINCT FROM OLD."assigned_at" THEN
        RAISE EXCEPTION 'reassessment assignment/provenance is immutable' USING ERRCODE = 'check_violation';
    END IF;
    IF OLD."status" = 'ARCHIVED' AND NEW IS DISTINCT FROM OLD THEN
        RAISE EXCEPTION 'archived reassessment is immutable' USING ERRCODE = 'check_violation';
    END IF;
    IF OLD."status" = 'COMPLETED' AND (
           NEW."outcome"               IS DISTINCT FROM OLD."outcome"
        OR NEW."prior_accuracy"        IS DISTINCT FROM OLD."prior_accuracy"
        OR NEW."reassessment_accuracy" IS DISTINCT FROM OLD."reassessment_accuracy"
        OR NEW."completed_at"          IS DISTINCT FROM OLD."completed_at") THEN
        RAISE EXCEPTION 'completed reassessment result is immutable' USING ERRCODE = 'check_violation';
    END IF;
    IF NOT ((OLD."status" = NEW."status" AND OLD."status" <> 'ARCHIVED')
         OR (OLD."status" = 'PENDING'   AND NEW."status" = 'COMPLETED')
         OR (OLD."status" = 'COMPLETED' AND NEW."status" = 'ARCHIVED')
         OR (NEW IS NOT DISTINCT FROM OLD)) THEN
        RAISE EXCEPTION 'illegal reassessment transition % -> %', OLD."status", NEW."status"
            USING ERRCODE = 'check_violation';
    END IF;
    IF OLD."status" = 'PENDING' AND NEW."status" = 'COMPLETED' AND NOT EXISTS (
        SELECT 1 FROM "student_attempt_submissions" s WHERE s."reassessment_id" = NEW."id") THEN
        RAISE EXCEPTION 'reassessment cannot be completed without a submission'
            USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER "reassessments_lifecycle_guard_trg"
    BEFORE UPDATE OR DELETE ON "reassessments"
    FOR EACH ROW EXECUTE FUNCTION "reassessments_lifecycle_guard"();

-- -----------------------------------------------------------------------------

COMMIT;
