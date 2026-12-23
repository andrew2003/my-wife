-- Check-ins, sent reminders, wake challenges, sleep nights and habit days, kept across restarts
-- (spec 60 section 8). No image is stored.
CREATE TABLE "schedule"."routine_fact" (
  "user_id" text NOT NULL,
  "kind" text NOT NULL,
  "key" text NOT NULL,
  "data" jsonb NOT NULL,
  PRIMARY KEY ("user_id", "kind", "key")
);

GRANT SELECT, INSERT, UPDATE, DELETE ON "schedule"."routine_fact" TO schedule_app;

-- Row-level security (spec 40 section 5): every statement runs as schedule_app with app.user_id set.
ALTER TABLE "schedule"."routine_fact" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "schedule"."routine_fact" FORCE ROW LEVEL SECURITY;
CREATE POLICY user_isolation ON "schedule"."routine_fact"
  USING ("user_id" = current_setting('app.user_id', true))
  WITH CHECK ("user_id" = current_setting('app.user_id', true));
