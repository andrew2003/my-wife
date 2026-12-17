-- The ledger, its duplicate history and audit trail outlive the process (MW-399).
CREATE TABLE "budget"."ledger" (
  "user_id" text PRIMARY KEY,
  "record" jsonb NOT NULL
);

-- One row per audit entry of a ledger change. The service role may only add and read them.
CREATE TABLE "budget"."ledger_audit" (
  "user_id" text NOT NULL,
  "seq" integer NOT NULL,
  "entry" jsonb NOT NULL,
  PRIMARY KEY ("user_id", "seq")
);

-- Week closes received before the week ended; each is applied once it has.
CREATE TABLE "budget"."deferred_week_close" (
  "event_id" text PRIMARY KEY,
  "user_id" text NOT NULL,
  "close" jsonb NOT NULL
);

-- Row-level security (spec 40 section 5): the service switches to this role and sets app.user_id.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'budget_app') THEN
    CREATE ROLE budget_app NOLOGIN;
  END IF;
EXCEPTION WHEN duplicate_object OR unique_violation THEN
  NULL; -- another migration run created it first
END
$$;
DO $$
BEGIN
  GRANT budget_app TO CURRENT_USER;
EXCEPTION
  WHEN insufficient_privilege OR invalid_grant_operation THEN
    RAISE WARNING 'could not grant budget_app to %: %', CURRENT_USER, SQLERRM;
END
$$;
GRANT USAGE ON SCHEMA "budget" TO budget_app;
GRANT SELECT, INSERT, UPDATE ON "budget"."ledger" TO budget_app;
GRANT SELECT, INSERT ON "budget"."ledger_audit" TO budget_app;
GRANT SELECT, INSERT, DELETE ON "budget"."deferred_week_close" TO budget_app;

ALTER TABLE "budget"."ledger" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "budget"."ledger" FORCE ROW LEVEL SECURITY;
CREATE POLICY user_isolation ON "budget"."ledger"
  USING ("user_id" = current_setting('app.user_id', true))
  WITH CHECK ("user_id" = current_setting('app.user_id', true));

ALTER TABLE "budget"."ledger_audit" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "budget"."ledger_audit" FORCE ROW LEVEL SECURITY;
CREATE POLICY user_isolation ON "budget"."ledger_audit"
  USING ("user_id" = current_setting('app.user_id', true))
  WITH CHECK ("user_id" = current_setting('app.user_id', true));

ALTER TABLE "budget"."deferred_week_close" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "budget"."deferred_week_close" FORCE ROW LEVEL SECURITY;
CREATE POLICY user_isolation ON "budget"."deferred_week_close"
  USING ("user_id" = current_setting('app.user_id', true))
  WITH CHECK ("user_id" = current_setting('app.user_id', true));

-- The retries have no user: under app.job they read the records that may owe an event and the
-- deferred closes, and drop a close once applied.
CREATE POLICY job_lookup ON "budget"."ledger" FOR SELECT
  USING (current_setting('app.job', true) = 'retry');
CREATE POLICY job_lookup ON "budget"."deferred_week_close" FOR SELECT
  USING (current_setting('app.job', true) = 'retry');
CREATE POLICY job_done ON "budget"."deferred_week_close" FOR DELETE
  USING (current_setting('app.job', true) = 'retry');
