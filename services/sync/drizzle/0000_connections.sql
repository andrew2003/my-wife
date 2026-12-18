-- Calendar and sheet connections, kept across restarts (spec 41). Google refresh tokens and
-- Apple credentials are sealed (AES-256-GCM) before they reach these tables.
CREATE TABLE "sync"."link" (
  "user_id" text NOT NULL,
  "target" text NOT NULL,
  "state" text NOT NULL,
  "pending_state" text,
  "refresh_token_enc" text,
  "last_synced_at" timestamp with time zone,
  "mask_titles" boolean NOT NULL DEFAULT false,
  "calendar_id" text,
  PRIMARY KEY ("user_id", "target")
);

CREATE TABLE "sync"."apple_credential" (
  "user_id" text PRIMARY KEY,
  "sealed" text NOT NULL
);

-- Calendars the user connected in setup; one row per provider.
CREATE TABLE "sync"."chosen_provider" (
  "user_id" text NOT NULL,
  "provider" text NOT NULL,
  PRIMARY KEY ("user_id", "provider")
);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'sync_app') THEN
    CREATE ROLE sync_app NOLOGIN;
  END IF;
EXCEPTION WHEN duplicate_object THEN
  NULL; -- another migration run created it first
END
$$;
DO $$
BEGIN
  GRANT sync_app TO CURRENT_USER;
EXCEPTION
  WHEN insufficient_privilege OR invalid_grant_operation THEN
    RAISE WARNING 'could not grant sync_app to %: %', CURRENT_USER, SQLERRM;
END
$$;
GRANT USAGE ON SCHEMA "sync" TO sync_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON
  "sync"."link", "sync"."apple_credential", "sync"."chosen_provider"
TO sync_app;

-- Row-level security (spec 40 section 5): every statement runs as sync_app with app.user_id set.
ALTER TABLE "sync"."link" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "sync"."link" FORCE ROW LEVEL SECURITY;
CREATE POLICY user_isolation ON "sync"."link"
  USING ("user_id" = current_setting('app.user_id', true))
  WITH CHECK ("user_id" = current_setting('app.user_id', true));
ALTER TABLE "sync"."apple_credential" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "sync"."apple_credential" FORCE ROW LEVEL SECURITY;
CREATE POLICY user_isolation ON "sync"."apple_credential"
  USING ("user_id" = current_setting('app.user_id', true))
  WITH CHECK ("user_id" = current_setting('app.user_id', true));
ALTER TABLE "sync"."chosen_provider" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "sync"."chosen_provider" FORCE ROW LEVEL SECURITY;
CREATE POLICY user_isolation ON "sync"."chosen_provider"
  USING ("user_id" = current_setting('app.user_id', true))
  WITH CHECK ("user_id" = current_setting('app.user_id', true));
