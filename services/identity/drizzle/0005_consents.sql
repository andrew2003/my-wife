-- Consents and their audit trail (spec 40 section 3), kept across restarts.
CREATE TABLE "identity"."consents" (
  "user_id" text NOT NULL,
  "kind" text NOT NULL,
  "text_version" integer NOT NULL,
  "granted_at" timestamp with time zone NOT NULL,
  "revoked_at" timestamp with time zone,
  PRIMARY KEY ("user_id", "kind")
);

-- "seq" keeps the order of writes when two entries carry the same time.
CREATE TABLE "identity"."consent_audit" (
  "id" text PRIMARY KEY,
  "seq" bigint GENERATED ALWAYS AS IDENTITY,
  "user_id" text NOT NULL,
  "kind" text NOT NULL,
  "action" text NOT NULL,
  "text_version" integer NOT NULL,
  "at" timestamp with time zone NOT NULL
);
CREATE INDEX "consent_audit_user_idx" ON "identity"."consent_audit" ("user_id", "seq");

-- Row-level security, as in 0003. The audit trail is append-only: no UPDATE; DELETE is
-- for account deletion.
GRANT SELECT, INSERT, UPDATE, DELETE ON "identity"."consents" TO identity_app;
GRANT SELECT, INSERT, DELETE ON "identity"."consent_audit" TO identity_app;

ALTER TABLE "identity"."consents" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "identity"."consents" FORCE ROW LEVEL SECURITY;
CREATE POLICY user_isolation ON "identity"."consents"
  USING ("user_id" = current_setting('app.user_id', true))
  WITH CHECK ("user_id" = current_setting('app.user_id', true));

ALTER TABLE "identity"."consent_audit" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "identity"."consent_audit" FORCE ROW LEVEL SECURITY;
CREATE POLICY user_isolation ON "identity"."consent_audit"
  USING ("user_id" = current_setting('app.user_id', true))
  WITH CHECK ("user_id" = current_setting('app.user_id', true));
