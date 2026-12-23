-- Removals of overspends that had no penalty entry (MW-676): an older delivery of the overspend
-- arriving afterwards must not create one. One row per source, holding the latest removal.
CREATE TABLE "rules"."overspend_removal" (
  "user_id" text NOT NULL,
  "source_key" text NOT NULL,
  "record" jsonb NOT NULL,
  PRIMARY KEY ("user_id", "source_key")
);

GRANT SELECT, INSERT, UPDATE ON "rules"."overspend_removal" TO rules_app;

ALTER TABLE "rules"."overspend_removal" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "rules"."overspend_removal" FORCE ROW LEVEL SECURITY;
CREATE POLICY user_isolation ON "rules"."overspend_removal"
  USING ("user_id" = current_setting('app.user_id', true))
  WITH CHECK ("user_id" = current_setting('app.user_id', true));
