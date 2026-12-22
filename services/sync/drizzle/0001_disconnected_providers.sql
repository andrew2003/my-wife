-- Calendars the user disconnected: they stay out of the choice until connected again.
CREATE TABLE "sync"."disconnected_provider" (
  "user_id" text NOT NULL,
  "provider" text NOT NULL,
  PRIMARY KEY ("user_id", "provider")
);

GRANT SELECT, INSERT, UPDATE, DELETE ON "sync"."disconnected_provider" TO sync_app;

ALTER TABLE "sync"."disconnected_provider" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "sync"."disconnected_provider" FORCE ROW LEVEL SECURITY;
CREATE POLICY user_isolation ON "sync"."disconnected_provider"
  USING ("user_id" = current_setting('app.user_id', true))
  WITH CHECK ("user_id" = current_setting('app.user_id', true));
