-- What the calendar mirror must remember across restarts: which event stands for which entity,
-- per provider, and the last sync results of each user. Neither holds a credential.
CREATE TABLE "sync"."event_map" (
  "user_id" text NOT NULL,
  "provider" text NOT NULL,
  "entity_id" text NOT NULL,
  "external_id" text NOT NULL,
  "fingerprint" text NOT NULL,
  PRIMARY KEY ("user_id", "provider", "entity_id")
);

CREATE TABLE "sync"."calendar_state" (
  "user_id" text PRIMARY KEY,
  "state" jsonb NOT NULL
);

GRANT SELECT, INSERT, UPDATE, DELETE ON "sync"."event_map", "sync"."calendar_state" TO sync_app;

ALTER TABLE "sync"."event_map" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "sync"."event_map" FORCE ROW LEVEL SECURITY;
CREATE POLICY user_isolation ON "sync"."event_map"
  USING ("user_id" = current_setting('app.user_id', true))
  WITH CHECK ("user_id" = current_setting('app.user_id', true));
ALTER TABLE "sync"."calendar_state" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "sync"."calendar_state" FORCE ROW LEVEL SECURITY;
CREATE POLICY user_isolation ON "sync"."calendar_state"
  USING ("user_id" = current_setting('app.user_id', true))
  WITH CHECK ("user_id" = current_setting('app.user_id', true));
