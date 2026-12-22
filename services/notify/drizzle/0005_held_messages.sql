-- Messages held by quiet hours until a digest sends them, so they survive a restart (spec 31
-- section 1, #1470). The body is a locale key and parameters, not rendered text.
CREATE TABLE "notify"."held_message" (
  "user_id" text NOT NULL,
  "message_id" text NOT NULL,
  "message" jsonb NOT NULL,
  "since" timestamp with time zone NOT NULL,
  PRIMARY KEY ("user_id", "message_id")
);

GRANT SELECT, INSERT, UPDATE, DELETE ON "notify"."held_message" TO notify_app;

-- Row-level security like the other tables (spec 40 section 5). The digest job has no user yet,
-- so under app.job = 'sweep' it may only read; every change is made under the owner's id.
ALTER TABLE "notify"."held_message" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "notify"."held_message" FORCE ROW LEVEL SECURITY;
CREATE POLICY user_isolation ON "notify"."held_message"
  USING ("user_id" = current_setting('app.user_id', true))
  WITH CHECK ("user_id" = current_setting('app.user_id', true));
CREATE POLICY job_lookup ON "notify"."held_message" FOR SELECT
  USING (current_setting('app.job', true) = 'sweep');
