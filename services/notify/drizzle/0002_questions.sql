-- Chat questions and their state, so a pending question survives a restart and the expiry sweep
-- finds it again (spec 31 section 3). Options are display keys and stable values only.
CREATE TABLE "notify"."question" (
  "id" text PRIMARY KEY,
  "user_id" text NOT NULL,
  "source_service" text NOT NULL,
  "kind" text NOT NULL,
  "options" jsonb NOT NULL,
  "expires_at" timestamp with time zone NOT NULL,
  "state" text NOT NULL,
  "subject_ref" text,
  "created_at" timestamp with time zone NOT NULL DEFAULT now()
);
CREATE INDEX "question_state_expires_idx" ON "notify"."question" ("state", "expires_at");
CREATE INDEX "question_user_idx" ON "notify"."question" ("user_id");

GRANT SELECT, INSERT, UPDATE, DELETE ON "notify"."question" TO notify_app;
