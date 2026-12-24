-- Sick, travel and holiday periods learned from `special_mode.started` (MW-644): a week that
-- overlaps one is not a clean week in the budget history.
CREATE TABLE "budget"."special_period" (
  "user_id" text NOT NULL,
  "id" text NOT NULL,
  "starts_at" timestamptz NOT NULL,
  -- Exclusive end.
  "ends_at" timestamptz NOT NULL,
  PRIMARY KEY ("user_id", "id")
);

GRANT SELECT, INSERT ON "budget"."special_period" TO budget_app;

ALTER TABLE "budget"."special_period" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "budget"."special_period" FORCE ROW LEVEL SECURITY;
CREATE POLICY user_isolation ON "budget"."special_period"
  USING ("user_id" = current_setting('app.user_id', true))
  WITH CHECK ("user_id" = current_setting('app.user_id', true));
