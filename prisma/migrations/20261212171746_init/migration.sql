-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateEnum
CREATE TYPE "AssessmentKind" AS ENUM ('QUIZ', 'MIDTERM', 'ENDTERM', 'ASSIGNMENT', 'OTHER');

-- CreateEnum
CREATE TYPE "QuestionType" AS ENUM ('MCQ', 'MSQ', 'NAT', 'DESCRIPTIVE', 'TRUE_FALSE', 'FILL_IN_BLANK', 'MATCH', 'OTHER');

-- CreateEnum
CREATE TYPE "DatePrecision" AS ENUM ('DAY', 'MONTH', 'YEAR');

-- CreateEnum
CREATE TYPE "Difficulty" AS ENUM ('EASY', 'MEDIUM', 'HARD');

-- CreateEnum
CREATE TYPE "TopicMappingSource" AS ENUM ('SOURCE_FILE', 'MANUAL', 'MODEL');

-- CreateEnum
CREATE TYPE "IngestionStatus" AS ENUM ('RECEIVED', 'PROCESSING', 'SUCCEEDED', 'DUPLICATE', 'FAILED');

-- CreateTable
CREATE TABLE "subjects" (
    "id" UUID NOT NULL,
    "code" VARCHAR(32) NOT NULL,
    "name" VARCHAR(200) NOT NULL,
    "description" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "subjects_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "assessment_types" (
    "id" UUID NOT NULL,
    "subject_id" UUID NOT NULL,
    "code" VARCHAR(32) NOT NULL,
    "name" VARCHAR(100) NOT NULL,
    "kind" "AssessmentKind" NOT NULL,
    "sequence" INTEGER,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "assessment_types_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "syllabus_topics" (
    "id" UUID NOT NULL,
    "subject_id" UUID NOT NULL,
    "parent_id" UUID,
    "slug" VARCHAR(100) NOT NULL,
    "name" VARCHAR(200) NOT NULL,
    "description" TEXT,
    "position" INTEGER NOT NULL DEFAULT 0,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "syllabus_topics_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "question_papers" (
    "id" UUID NOT NULL,
    "assessment_type_id" UUID NOT NULL,
    "ingestion_job_id" UUID NOT NULL,
    "academic_year" VARCHAR(9) NOT NULL,
    "term" VARCHAR(30) NOT NULL DEFAULT 'regular',
    "variant" VARCHAR(50) NOT NULL DEFAULT 'main',
    "exam_date" DATE NOT NULL,
    "exam_date_precision" "DatePrecision" NOT NULL DEFAULT 'DAY',
    "title" VARCHAR(300),
    "total_marks" DECIMAL(7,2) NOT NULL,
    "duration_minutes" INTEGER,
    "instructions" TEXT,
    "content_fingerprint" VARCHAR(80) NOT NULL,
    "metadata" JSONB,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "question_papers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "paper_sections" (
    "id" UUID NOT NULL,
    "paper_id" UUID NOT NULL,
    "label" VARCHAR(20) NOT NULL,
    "title" VARCHAR(200),
    "instructions" TEXT,
    "position" INTEGER NOT NULL,
    "required_attempts" INTEGER,

    CONSTRAINT "paper_sections_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "questions" (
    "id" UUID NOT NULL,
    "paper_id" UUID NOT NULL,
    "section_id" UUID,
    "parent_id" UUID,
    "position" INTEGER NOT NULL,
    "number" VARCHAR(20) NOT NULL,
    "type" "QuestionType" NOT NULL,
    "stem" TEXT NOT NULL,
    "marks" DECIMAL(6,2) NOT NULL,
    "negative_marks" DECIMAL(6,2) NOT NULL DEFAULT 0,
    "options" JSONB,
    "answer" JSONB,
    "explanation" TEXT,
    "difficulty" "Difficulty",
    "content_hash" VARCHAR(80) NOT NULL,
    "metadata" JSONB,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "questions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "question_topics" (
    "question_id" UUID NOT NULL,
    "topic_id" UUID NOT NULL,
    "weight" DECIMAL(4,3) NOT NULL DEFAULT 1,
    "source" "TopicMappingSource" NOT NULL DEFAULT 'SOURCE_FILE',
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "question_topics_pkey" PRIMARY KEY ("question_id","topic_id")
);

-- CreateTable
CREATE TABLE "ingestion_jobs" (
    "id" UUID NOT NULL,
    "assessment_type_id" UUID,
    "status" "IngestionStatus" NOT NULL DEFAULT 'RECEIVED',
    "source_filename" VARCHAR(255),
    "request_id" VARCHAR(128),
    "raw_payload" JSONB NOT NULL,
    "content_fingerprint" VARCHAR(80),
    "errors" JSONB,
    "summary" JSONB,
    "started_at" TIMESTAMPTZ(3),
    "finished_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ingestion_jobs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "subjects_code_key" ON "subjects"("code");

-- CreateIndex
CREATE UNIQUE INDEX "assessment_types_subject_id_code_key" ON "assessment_types"("subject_id", "code");

-- CreateIndex
CREATE INDEX "syllabus_topics_parent_id_idx" ON "syllabus_topics"("parent_id");

-- CreateIndex
CREATE UNIQUE INDEX "syllabus_topics_subject_id_slug_key" ON "syllabus_topics"("subject_id", "slug");

-- CreateIndex
CREATE UNIQUE INDEX "question_papers_ingestion_job_id_key" ON "question_papers"("ingestion_job_id");

-- CreateIndex
CREATE INDEX "question_papers_assessment_type_id_exam_date_idx" ON "question_papers"("assessment_type_id", "exam_date");

-- CreateIndex
CREATE INDEX "question_papers_content_fingerprint_idx" ON "question_papers"("content_fingerprint");

-- CreateIndex
CREATE UNIQUE INDEX "question_papers_identity_key" ON "question_papers"("assessment_type_id", "academic_year", "term", "variant");

-- CreateIndex
CREATE UNIQUE INDEX "paper_sections_paper_id_position_key" ON "paper_sections"("paper_id", "position");

-- CreateIndex
CREATE UNIQUE INDEX "paper_sections_paper_id_id_key" ON "paper_sections"("paper_id", "id");

-- CreateIndex
CREATE INDEX "questions_section_id_idx" ON "questions"("section_id");

-- CreateIndex
CREATE INDEX "questions_parent_id_idx" ON "questions"("parent_id");

-- CreateIndex
CREATE INDEX "questions_content_hash_idx" ON "questions"("content_hash");

-- CreateIndex
CREATE UNIQUE INDEX "questions_paper_id_position_key" ON "questions"("paper_id", "position");

-- CreateIndex
CREATE UNIQUE INDEX "questions_paper_id_id_key" ON "questions"("paper_id", "id");

-- CreateIndex
CREATE INDEX "question_topics_topic_id_idx" ON "question_topics"("topic_id");

-- CreateIndex
CREATE INDEX "ingestion_jobs_status_created_at_idx" ON "ingestion_jobs"("status", "created_at");

-- CreateIndex
CREATE INDEX "ingestion_jobs_assessment_type_id_created_at_idx" ON "ingestion_jobs"("assessment_type_id", "created_at");

-- CreateIndex
CREATE INDEX "ingestion_jobs_content_fingerprint_idx" ON "ingestion_jobs"("content_fingerprint");

-- AddForeignKey
ALTER TABLE "assessment_types" ADD CONSTRAINT "assessment_types_subject_id_fkey" FOREIGN KEY ("subject_id") REFERENCES "subjects"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "syllabus_topics" ADD CONSTRAINT "syllabus_topics_subject_id_fkey" FOREIGN KEY ("subject_id") REFERENCES "subjects"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "syllabus_topics" ADD CONSTRAINT "syllabus_topics_parent_id_fkey" FOREIGN KEY ("parent_id") REFERENCES "syllabus_topics"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "question_papers" ADD CONSTRAINT "question_papers_assessment_type_id_fkey" FOREIGN KEY ("assessment_type_id") REFERENCES "assessment_types"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "question_papers" ADD CONSTRAINT "question_papers_ingestion_job_id_fkey" FOREIGN KEY ("ingestion_job_id") REFERENCES "ingestion_jobs"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "paper_sections" ADD CONSTRAINT "paper_sections_paper_id_fkey" FOREIGN KEY ("paper_id") REFERENCES "question_papers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "questions" ADD CONSTRAINT "questions_paper_id_fkey" FOREIGN KEY ("paper_id") REFERENCES "question_papers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "questions" ADD CONSTRAINT "questions_paper_id_section_id_fkey" FOREIGN KEY ("paper_id", "section_id") REFERENCES "paper_sections"("paper_id", "id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "questions" ADD CONSTRAINT "questions_paper_id_parent_id_fkey" FOREIGN KEY ("paper_id", "parent_id") REFERENCES "questions"("paper_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "question_topics" ADD CONSTRAINT "question_topics_question_id_fkey" FOREIGN KEY ("question_id") REFERENCES "questions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "question_topics" ADD CONSTRAINT "question_topics_topic_id_fkey" FOREIGN KEY ("topic_id") REFERENCES "syllabus_topics"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ingestion_jobs" ADD CONSTRAINT "ingestion_jobs_assessment_type_id_fkey" FOREIGN KEY ("assessment_type_id") REFERENCES "assessment_types"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- ============================================================================
-- CUSTOM SQL — hand-written, NOT generated by Prisma.
-- Prisma Migrate does not track CHECK constraints, functions or triggers: it
-- will neither create nor drop them in future migrations. Preserve this block
-- whenever the migration is regenerated or edited.
--
-- These are database-level backstops. The ingestion validator is the primary
-- validation layer and reports friendly, structured errors before any write.
-- Rules that remain application-only (weight sums, container marks = sum of
-- children, section attempt totals, leaf-only topics, topic tree cycles) are
-- listed in docs/data-rules.md.
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1. CHECK constraints (8)
-- ---------------------------------------------------------------------------

-- Topic hierarchy: a topic cannot be its own parent.
ALTER TABLE "syllabus_topics"
  ADD CONSTRAINT "syllabus_topics_parent_not_self_chk" CHECK ("parent_id" <> "id");

-- Papers: declared total must be positive; academic year is "YYYY" or "YYYY-YY".
ALTER TABLE "question_papers"
  ADD CONSTRAINT "question_papers_total_marks_positive_chk" CHECK ("total_marks" > 0),
  ADD CONSTRAINT "question_papers_academic_year_format_chk" CHECK ("academic_year" ~ '^\d{4}(-\d{2})?$');

-- Sections: "attempt any N" requires N >= 1 (NULL means attempt all).
ALTER TABLE "paper_sections"
  ADD CONSTRAINT "paper_sections_required_attempts_positive_chk" CHECK ("required_attempts" > 0);

-- Questions: marks are non-negative; a question cannot be its own parent.
ALTER TABLE "questions"
  ADD CONSTRAINT "questions_marks_non_negative_chk" CHECK ("marks" >= 0),
  ADD CONSTRAINT "questions_negative_marks_non_negative_chk" CHECK ("negative_marks" >= 0),
  ADD CONSTRAINT "questions_parent_not_self_chk" CHECK ("parent_id" <> "id");

-- Topic mapping: each weight is a share of the question in (0, 1].
ALTER TABLE "question_topics"
  ADD CONSTRAINT "question_topics_weight_range_chk" CHECK ("weight" > 0 AND "weight" <= 1);

-- ---------------------------------------------------------------------------
-- 2. Trigger: a question's topic must belong to the same subject as the
--    question's paper (questions → question_papers → assessment_types → subject).
--    Fires on insert, and on update of question_id/topic_id. If the question or
--    topic does not exist, it defers to the foreign keys to report the error.
-- ---------------------------------------------------------------------------
CREATE FUNCTION "enforce_question_topic_same_subject"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  question_subject UUID;
  topic_subject    UUID;
BEGIN
  SELECT a."subject_id" INTO question_subject
    FROM "questions" q
    JOIN "question_papers" p ON p."id" = q."paper_id"
    JOIN "assessment_types" a ON a."id" = p."assessment_type_id"
   WHERE q."id" = NEW."question_id";

  SELECT t."subject_id" INTO topic_subject
    FROM "syllabus_topics" t
   WHERE t."id" = NEW."topic_id";

  IF question_subject IS NULL OR topic_subject IS NULL THEN
    RETURN NEW; -- missing row: let the foreign key constraints raise the error
  END IF;

  IF question_subject <> topic_subject THEN
    RAISE EXCEPTION 'question_topics: topic % does not belong to the subject of question %',
      NEW."topic_id", NEW."question_id"
      USING ERRCODE = 'check_violation',
            CONSTRAINT = 'question_topics_same_subject_trg';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER "question_topics_same_subject_trg"
  BEFORE INSERT OR UPDATE OF "question_id", "topic_id" ON "question_topics"
  FOR EACH ROW EXECUTE FUNCTION "enforce_question_topic_same_subject"();

-- ---------------------------------------------------------------------------
-- 3. Deferred constraint trigger: a sub-question must have exactly the same
--    section_id as its parent (both NULL, or the same section).
--    Checked in both directions:
--      a) a question vs. its parent   (child inserted, re-parented or moved)
--      b) a question vs. its children (parent moved to another section)
--    DEFERRABLE INITIALLY DEFERRED: evaluated at COMMIT, so a parent and its
--    children can be moved together within one transaction. A violation makes
--    the COMMIT fail. The row is re-read at commit time so later changes in the
--    same transaction are respected; deleted rows are skipped.
-- ---------------------------------------------------------------------------
CREATE FUNCTION "enforce_subquestion_same_section"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  current_section UUID;
  current_parent  UUID;
BEGIN
  SELECT q."section_id", q."parent_id" INTO current_section, current_parent
    FROM "questions" q
   WHERE q."id" = NEW."id";

  IF NOT FOUND THEN
    RETURN NULL; -- row deleted later in the same transaction
  END IF;

  -- a) this question vs. its parent
  IF current_parent IS NOT NULL AND EXISTS (
       SELECT 1 FROM "questions" p
        WHERE p."id" = current_parent
          AND p."section_id" IS DISTINCT FROM current_section) THEN
    RAISE EXCEPTION 'questions: sub-question % is not in the same section as its parent %',
      NEW."id", current_parent
      USING ERRCODE = 'check_violation',
            CONSTRAINT = 'questions_same_section_as_parent_trg';
  END IF;

  -- b) this question vs. its sub-questions
  IF EXISTS (
       SELECT 1 FROM "questions" c
        WHERE c."parent_id" = NEW."id"
          AND c."section_id" IS DISTINCT FROM current_section) THEN
    RAISE EXCEPTION 'questions: question % has sub-questions in a different section',
      NEW."id"
      USING ERRCODE = 'check_violation',
            CONSTRAINT = 'questions_same_section_as_parent_trg';
  END IF;

  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER "questions_same_section_as_parent_trg"
  AFTER INSERT OR UPDATE OF "parent_id", "section_id" ON "questions"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION "enforce_subquestion_same_section"();
