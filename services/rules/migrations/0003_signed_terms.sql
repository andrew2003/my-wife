-- The reward and penalty values in force at signing and the cycle length (MW-534); the contract
-- does not carry them. NULL for contracts signed before.
ALTER TABLE "rules"."contract" ADD COLUMN "terms" jsonb;

-- Cycles budget has closed: every computation of such a cycle is done.
CREATE TABLE "rules"."closed_cycle" (
  "user_id" text NOT NULL,
  "cycle_id" text NOT NULL,
  PRIMARY KEY ("user_id", "cycle_id")
);

GRANT SELECT, INSERT ON "rules"."closed_cycle" TO rules_app;

ALTER TABLE "rules"."closed_cycle" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "rules"."closed_cycle" FORCE ROW LEVEL SECURITY;
CREATE POLICY user_isolation ON "rules"."closed_cycle"
  USING ("user_id" = current_setting('app.user_id', true))
  WITH CHECK ("user_id" = current_setting('app.user_id', true));
