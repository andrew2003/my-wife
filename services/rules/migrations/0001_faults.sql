-- The fault ledger, its audit trail and the reasons of the signals outlive the process (MW-450).
CREATE TABLE "rules"."fault" (
  "user_id" text NOT NULL,
  "id" text NOT NULL,
  "seq" bigint GENERATED ALWAYS AS IDENTITY,
  "signal_ref" text NOT NULL,
  "type" text NOT NULL,
  "status" text NOT NULL,
  "honest_reason" boolean NOT NULL,
  "occurred_at" timestamptz NOT NULL,
  "entry" jsonb NOT NULL,
  "event_type" text NOT NULL,
  "event_published_at" timestamptz,
  PRIMARY KEY ("user_id", "id"),
  UNIQUE ("user_id", "signal_ref")
);
CREATE INDEX "fault_recency" ON "rules"."fault" ("user_id", "occurred_at" DESC, "id" DESC);

-- One row per change of a fault. The service role may only add and read them.
CREATE TABLE "rules"."fault_audit" (
  "user_id" text NOT NULL,
  "seq" bigint GENERATED ALWAYS AS IDENTITY,
  "fault_id" text NOT NULL,
  "record" jsonb NOT NULL,
  PRIMARY KEY ("user_id", "seq")
);

-- `reason.given` by signal; the first one of a signal is kept.
CREATE TABLE "rules"."held_reason" (
  "user_id" text NOT NULL,
  "signal_ref" text NOT NULL,
  "reason" jsonb NOT NULL,
  PRIMARY KEY ("user_id", "signal_ref")
);

-- Row-level security (spec 40 section 5): the service switches to this role and sets app.user_id.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rules_app') THEN
    CREATE ROLE rules_app NOLOGIN;
  END IF;
EXCEPTION WHEN duplicate_object OR unique_violation THEN
  NULL; -- another migration run created it first
END
$$;
DO $$
BEGIN
  GRANT rules_app TO CURRENT_USER;
EXCEPTION
  WHEN insufficient_privilege OR invalid_grant_operation THEN
    RAISE WARNING 'could not grant rules_app to %: %', CURRENT_USER, SQLERRM;
END
$$;
GRANT USAGE ON SCHEMA "rules" TO rules_app;
GRANT SELECT, INSERT, UPDATE ON "rules"."fault" TO rules_app;
GRANT SELECT, INSERT ON "rules"."fault_audit" TO rules_app;
GRANT SELECT, INSERT ON "rules"."held_reason" TO rules_app;

ALTER TABLE "rules"."fault" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "rules"."fault" FORCE ROW LEVEL SECURITY;
CREATE POLICY user_isolation ON "rules"."fault"
  USING ("user_id" = current_setting('app.user_id', true))
  WITH CHECK ("user_id" = current_setting('app.user_id', true));

ALTER TABLE "rules"."fault_audit" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "rules"."fault_audit" FORCE ROW LEVEL SECURITY;
CREATE POLICY user_isolation ON "rules"."fault_audit"
  USING ("user_id" = current_setting('app.user_id', true))
  WITH CHECK ("user_id" = current_setting('app.user_id', true));

ALTER TABLE "rules"."held_reason" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "rules"."held_reason" FORCE ROW LEVEL SECURITY;
CREATE POLICY user_isolation ON "rules"."held_reason"
  USING ("user_id" = current_setting('app.user_id', true))
  WITH CHECK ("user_id" = current_setting('app.user_id', true));

-- The fault job has no user: under app.job it reads the ledger to find the users.
CREATE POLICY job_lookup ON "rules"."fault" FOR SELECT
  USING (current_setting('app.job', true) = 'faults');
