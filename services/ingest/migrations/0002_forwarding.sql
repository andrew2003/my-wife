-- Each user's private forwarding address and the Gmail confirmation waiting for them (MW-381).
CREATE TABLE "ingest"."forwarding_address" (
  "user_id" text PRIMARY KEY,
  "token" text NOT NULL,
  "created_at" timestamp with time zone NOT NULL
);
CREATE UNIQUE INDEX "forwarding_address_token_uq" ON "ingest"."forwarding_address" ("token");

CREATE TABLE "ingest"."forwarding_confirmation" (
  "user_id" text PRIMARY KEY,
  "code" text NOT NULL,
  "link" text,
  "expires_at" timestamp with time zone NOT NULL
);

-- Row-level security (spec 40 section 5): the service switches to this role and sets app.user_id.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ingest_app') THEN
    CREATE ROLE ingest_app NOLOGIN;
  END IF;
EXCEPTION WHEN duplicate_object THEN
  NULL; -- another migration run created it first
END
$$;
DO $$
BEGIN
  GRANT ingest_app TO CURRENT_USER;
EXCEPTION
  WHEN insufficient_privilege OR invalid_grant_operation THEN
    RAISE WARNING 'could not grant ingest_app to %: %', CURRENT_USER, SQLERRM;
END
$$;
GRANT USAGE ON SCHEMA "ingest" TO ingest_app;
GRANT SELECT, INSERT, UPDATE, DELETE
  ON "ingest"."forwarding_address", "ingest"."forwarding_confirmation" TO ingest_app;

ALTER TABLE "ingest"."forwarding_address" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ingest"."forwarding_address" FORCE ROW LEVEL SECURITY;
CREATE POLICY user_isolation ON "ingest"."forwarding_address"
  USING ("user_id" = current_setting('app.user_id', true))
  WITH CHECK ("user_id" = current_setting('app.user_id', true));
-- Inbound mail names only the address: that lookup may read the one row of its token.
CREATE POLICY address_lookup ON "ingest"."forwarding_address" FOR SELECT
  USING ("token" = current_setting('app.address_token', true));

ALTER TABLE "ingest"."forwarding_confirmation" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ingest"."forwarding_confirmation" FORCE ROW LEVEL SECURITY;
CREATE POLICY user_isolation ON "ingest"."forwarding_confirmation"
  USING ("user_id" = current_setting('app.user_id', true))
  WITH CHECK ("user_id" = current_setting('app.user_id', true));
