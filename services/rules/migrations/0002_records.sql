-- Penalties, debt, trial, contracts, weekly results, rewards, evidence and incidents outlive the
-- process (MW-456). Records are stored as jsonb with the columns that make them unique.
CREATE TABLE "rules"."penalty" (
  "user_id" text NOT NULL,
  "id" text NOT NULL,
  "seq" bigint GENERATED ALWAYS AS IDENTITY,
  -- The fact that caused the penalty: one penalty per fact.
  "source_key" text NOT NULL,
  -- Bank reference of the receipt that paid it: one reference pays one penalty.
  "payment_ref" text,
  "entry" jsonb NOT NULL,
  "event_published_at" timestamptz,
  "paid_event_published_at" timestamptz,
  PRIMARY KEY ("user_id", "id"),
  UNIQUE ("user_id", "source_key"),
  UNIQUE ("user_id", "payment_ref")
);

CREATE TABLE "rules"."penalty_audit" (
  "user_id" text NOT NULL,
  "seq" bigint GENERATED ALWAYS AS IDENTITY,
  "penalty_id" text NOT NULL,
  "record" jsonb NOT NULL,
  PRIMARY KEY ("user_id", "seq")
);

CREATE TABLE "rules"."penalty_debt" (
  "user_id" text NOT NULL,
  "seq" bigint GENERATED ALWAYS AS IDENTITY,
  "penalty_id" text NOT NULL,
  -- 0 for the record of the issuance, the new amount for the record of a raise.
  "raise_key" bigint NOT NULL,
  "record" jsonb NOT NULL,
  PRIMARY KEY ("user_id", "seq"),
  UNIQUE ("user_id", "penalty_id", "raise_key")
);

CREATE TABLE "rules"."trial" (
  "user_id" text PRIMARY KEY,
  "record" jsonb NOT NULL
);

CREATE TABLE "rules"."trial_entry" (
  "user_id" text NOT NULL,
  "id" text NOT NULL,
  "seq" bigint GENERATED ALWAYS AS IDENTITY,
  "status" text NOT NULL,
  "entry" jsonb NOT NULL,
  PRIMARY KEY ("user_id", "id")
);

CREATE TABLE "rules"."contract" (
  "user_id" text NOT NULL,
  "id" text NOT NULL,
  "cycle_id" text NOT NULL,
  "version" integer NOT NULL,
  "contract" jsonb NOT NULL,
  "event_published_at" timestamptz,
  PRIMARY KEY ("user_id", "id"),
  UNIQUE ("user_id", "cycle_id", "version")
);

CREATE TABLE "rules"."opened_cycle" (
  "user_id" text NOT NULL,
  "first_day" text NOT NULL,
  "cycle_id" text NOT NULL,
  PRIMARY KEY ("user_id", "first_day")
);

CREATE TABLE "rules"."weekly_penalty" (
  "user_id" text NOT NULL,
  "week_id" text NOT NULL,
  "first_day" text NOT NULL,
  "record" jsonb NOT NULL,
  PRIMARY KEY ("user_id", "week_id")
);

CREATE TABLE "rules"."reward_week" (
  "user_id" text NOT NULL,
  "week_id" text NOT NULL,
  "first_day" text NOT NULL,
  "record" jsonb NOT NULL,
  PRIMARY KEY ("user_id", "week_id")
);

-- `week.closed` waiting for the faults of its week; `kind` is the computation that waits.
CREATE TABLE "rules"."deferred_week" (
  "user_id" text NOT NULL,
  "kind" text NOT NULL,
  "week_id" text NOT NULL,
  "first_day" text NOT NULL,
  "event" jsonb NOT NULL,
  PRIMARY KEY ("user_id", "kind", "week_id")
);

-- `sealed` is the encrypted file; the clear file is never stored.
CREATE TABLE "rules"."evidence" (
  "user_id" text NOT NULL,
  "id" text NOT NULL,
  "fault_id" text NOT NULL,
  "record" jsonb NOT NULL,
  "sealed" bytea NOT NULL,
  PRIMARY KEY ("user_id", "id")
);

CREATE TABLE "rules"."incident" (
  "id" text PRIMARY KEY,
  "incident_window" jsonb NOT NULL
);

GRANT SELECT, INSERT, UPDATE ON "rules"."penalty" TO rules_app;
GRANT SELECT, INSERT ON "rules"."penalty_audit" TO rules_app;
GRANT SELECT, INSERT ON "rules"."penalty_debt" TO rules_app;
GRANT SELECT, INSERT, UPDATE ON "rules"."trial" TO rules_app;
GRANT SELECT, INSERT, UPDATE ON "rules"."trial_entry" TO rules_app;
-- A signed contract is immutable: only the publish marker may change.
GRANT SELECT, INSERT, UPDATE ("event_published_at") ON "rules"."contract" TO rules_app;
GRANT SELECT, INSERT ON "rules"."opened_cycle" TO rules_app;
GRANT SELECT, INSERT, UPDATE ON "rules"."weekly_penalty" TO rules_app;
GRANT SELECT, INSERT, UPDATE ON "rules"."reward_week" TO rules_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON "rules"."deferred_week" TO rules_app;
GRANT SELECT, INSERT, DELETE ON "rules"."evidence" TO rules_app;
GRANT SELECT, INSERT, UPDATE ON "rules"."incident" TO rules_app;

-- Row-level security, as for the fault ledger.
DO $$
DECLARE
  name text;
BEGIN
  FOREACH name IN ARRAY ARRAY[
    'penalty', 'penalty_audit', 'penalty_debt', 'trial', 'trial_entry', 'contract',
    'opened_cycle', 'weekly_penalty', 'reward_week', 'deferred_week', 'evidence'
  ] LOOP
    EXECUTE format('ALTER TABLE "rules".%I ENABLE ROW LEVEL SECURITY', name);
    EXECUTE format('ALTER TABLE "rules".%I FORCE ROW LEVEL SECURITY', name);
    EXECUTE format(
      'CREATE POLICY user_isolation ON "rules".%I '
      'USING ("user_id" = current_setting(''app.user_id'', true)) '
      'WITH CHECK ("user_id" = current_setting(''app.user_id'', true))', name);
  END LOOP;
  -- The jobs have no user: under app.job they read these to find what is still open.
  FOREACH name IN ARRAY ARRAY['trial', 'trial_entry', 'deferred_week', 'evidence'] LOOP
    EXECUTE format(
      'CREATE POLICY job_lookup ON "rules".%I FOR SELECT '
      'USING (current_setting(''app.job'', true) = ''rules'')', name);
  END LOOP;
END
$$;
