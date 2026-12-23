-- Sick, travel and holiday periods learned from `special_mode.started` (MW-637): a fault detected
-- later inside one is waived also after a restart.
CREATE TABLE "rules"."special_period" (
  "user_id" text NOT NULL,
  "id" text NOT NULL,
  "period" jsonb NOT NULL,
  PRIMARY KEY ("user_id", "id")
);

GRANT SELECT, INSERT ON "rules"."special_period" TO rules_app;

ALTER TABLE "rules"."special_period" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "rules"."special_period" FORCE ROW LEVEL SECURITY;
CREATE POLICY user_isolation ON "rules"."special_period"
  USING ("user_id" = current_setting('app.user_id', true))
  WITH CHECK ("user_id" = current_setting('app.user_id', true));
