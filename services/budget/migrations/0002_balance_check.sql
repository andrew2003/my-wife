-- The balances of the weekly check and the gaps it found outlive the process (MW-669).

-- One row per submitted balance. The service role may only add and read them.
CREATE TABLE "budget"."balance_snapshot" (
  "user_id" text NOT NULL,
  "bank_account_id" text NOT NULL,
  "taken_at" timestamptz NOT NULL,
  -- As submitted: the id of a discrepancy is built from this text.
  "taken_at_text" text NOT NULL,
  "balance_vnd" bigint NOT NULL,
  "source" text NOT NULL,
  PRIMARY KEY ("user_id", "bank_account_id", "taken_at")
);

-- What the check holds about one checked period: the open gap and what it last reported.
CREATE TABLE "budget"."balance_period" (
  "user_id" text NOT NULL,
  "id" text NOT NULL,
  "bank_account_id" text NOT NULL,
  "taken_at_text" text NOT NULL,
  -- Null when the period has no open gap.
  "gap_vnd" bigint,
  -- Reference of the ledger entry an answer is booking for this gap.
  "booking_ref" text,
  -- Null until a discrepancy was reported; "open_diff_vnd" is null once it was closed.
  "revision" integer,
  "open_diff_vnd" bigint,
  PRIMARY KEY ("user_id", "id")
);

GRANT SELECT, INSERT ON "budget"."balance_snapshot" TO budget_app;
GRANT SELECT, INSERT, UPDATE ON "budget"."balance_period" TO budget_app;

ALTER TABLE "budget"."balance_snapshot" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "budget"."balance_snapshot" FORCE ROW LEVEL SECURITY;
CREATE POLICY user_isolation ON "budget"."balance_snapshot"
  USING ("user_id" = current_setting('app.user_id', true))
  WITH CHECK ("user_id" = current_setting('app.user_id', true));

ALTER TABLE "budget"."balance_period" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "budget"."balance_period" FORCE ROW LEVEL SECURITY;
CREATE POLICY user_isolation ON "budget"."balance_period"
  USING ("user_id" = current_setting('app.user_id', true))
  WITH CHECK ("user_id" = current_setting('app.user_id', true));
