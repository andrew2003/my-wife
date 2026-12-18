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

-- Row-level security like the other tables (spec 40 section 5): every statement runs as
-- notify_app with app.user_id set. The expiry sweep and the lookup by question id have no user
-- yet, so under app.job = 'sweep' they may only read; every change is made under the owner's id.
ALTER TABLE "notify"."question" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "notify"."question" FORCE ROW LEVEL SECURITY;
CREATE POLICY user_isolation ON "notify"."question"
  USING ("user_id" = current_setting('app.user_id', true))
  WITH CHECK ("user_id" = current_setting('app.user_id', true));
CREATE POLICY job_lookup ON "notify"."question" FOR SELECT
  USING (current_setting('app.job', true) = 'sweep');
