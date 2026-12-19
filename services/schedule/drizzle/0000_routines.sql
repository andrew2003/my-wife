-- Routine definitions and pending level changes, kept across restarts (spec 60 section 8).
CREATE TABLE "schedule"."routine_def" (
  "user_id" text NOT NULL,
  "id" text NOT NULL,
  "seq" bigserial NOT NULL,
  "data" jsonb NOT NULL,
  PRIMARY KEY ("user_id", "id")
);

CREATE TABLE "schedule"."routine_level_change" (
  "user_id" text NOT NULL,
  "routine_id" text NOT NULL,
  "data" jsonb NOT NULL,
  PRIMARY KEY ("user_id", "routine_id")
);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'schedule_app') THEN
    CREATE ROLE schedule_app NOLOGIN;
  END IF;
EXCEPTION WHEN duplicate_object THEN
  NULL; -- another migration run created it first
END
$$;
DO $$
BEGIN
  GRANT schedule_app TO CURRENT_USER;
EXCEPTION
  WHEN insufficient_privilege OR invalid_grant_operation THEN
    RAISE WARNING 'could not grant schedule_app to %: %', CURRENT_USER, SQLERRM;
END
$$;
GRANT USAGE ON SCHEMA "schedule" TO schedule_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON
  "schedule"."routine_def", "schedule"."routine_level_change"
TO schedule_app;
GRANT USAGE ON SEQUENCE "schedule"."routine_def_seq_seq" TO schedule_app;

-- Row-level security (spec 40 section 5): every statement runs as schedule_app with app.user_id set.
ALTER TABLE "schedule"."routine_def" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "schedule"."routine_def" FORCE ROW LEVEL SECURITY;
CREATE POLICY user_isolation ON "schedule"."routine_def"
  USING ("user_id" = current_setting('app.user_id', true))
  WITH CHECK ("user_id" = current_setting('app.user_id', true));
ALTER TABLE "schedule"."routine_level_change" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "schedule"."routine_level_change" FORCE ROW LEVEL SECURITY;
CREATE POLICY user_isolation ON "schedule"."routine_level_change"
  USING ("user_id" = current_setting('app.user_id', true))
  WITH CHECK ("user_id" = current_setting('app.user_id', true));
