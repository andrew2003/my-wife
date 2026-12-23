-- Admin audit log, incidents and feature flags (spec 50), kept across restarts.
-- The audit log and incidents are platform records with no user_id, so they have no row-level
-- security; the admin routes and the incident scope check guard them.
CREATE TABLE "identity"."admin_audit" (
  "id" text PRIMARY KEY,
  "seq" bigint GENERATED ALWAYS AS IDENTITY,
  "actor_id" text NOT NULL,
  "action" text NOT NULL,
  "target_id" text NOT NULL,
  "before" jsonb,
  "after" jsonb,
  "at" timestamp with time zone NOT NULL
);

CREATE TABLE "identity"."incidents" (
  "id" text PRIMARY KEY,
  "seq" bigint GENERATED ALWAYS AS IDENTITY,
  "state" text NOT NULL,
  "starts_at" timestamp with time zone NOT NULL,
  "ends_at" timestamp with time zone,
  "scope" jsonb NOT NULL,
  "reason" text NOT NULL
);

CREATE TABLE "identity"."feature_flags" (
  "user_id" text NOT NULL,
  "flag" text NOT NULL,
  "enabled" boolean NOT NULL,
  PRIMARY KEY ("user_id", "flag")
);

GRANT SELECT, INSERT, UPDATE, DELETE ON "identity"."feature_flags" TO identity_app;

ALTER TABLE "identity"."feature_flags" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "identity"."feature_flags" FORCE ROW LEVEL SECURITY;
CREATE POLICY user_isolation ON "identity"."feature_flags"
  USING ("user_id" = current_setting('app.user_id', true))
  WITH CHECK ("user_id" = current_setting('app.user_id', true));
