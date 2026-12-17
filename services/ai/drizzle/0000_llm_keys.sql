-- LLM keys of users, one per user and model role. The key itself is only ever AES-256-GCM
-- ciphertext; secret_key_id names the master key that sealed it, for rotation.
CREATE TABLE "ai"."llm_key" (
  "user_id" text NOT NULL,
  "key_id" text NOT NULL,
  "role" text NOT NULL,
  "provider" text NOT NULL,
  "model" text NOT NULL,
  "valid" boolean NOT NULL,
  "secret_key_id" text NOT NULL,
  "sealed" text NOT NULL,
  PRIMARY KEY ("user_id", "key_id")
);
CREATE UNIQUE INDEX "llm_key_role_idx" ON "ai"."llm_key" ("user_id", "role");

-- Row-level security (spec 40 section 5): the service switches to this role and sets app.user_id.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ai_app') THEN
    CREATE ROLE ai_app NOLOGIN;
  END IF;
EXCEPTION WHEN duplicate_object THEN
  NULL; -- another migration run created it first
END
$$;
DO $$
BEGIN
  GRANT ai_app TO CURRENT_USER;
EXCEPTION
  WHEN insufficient_privilege OR invalid_grant_operation THEN
    RAISE WARNING 'could not grant ai_app to %: %', CURRENT_USER, SQLERRM;
END
$$;
GRANT USAGE ON SCHEMA "ai" TO ai_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON "ai"."llm_key" TO ai_app;

ALTER TABLE "ai"."llm_key" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ai"."llm_key" FORCE ROW LEVEL SECURITY;
CREATE POLICY user_isolation ON "ai"."llm_key"
  USING ("user_id" = current_setting('app.user_id', true))
  WITH CHECK ("user_id" = current_setting('app.user_id', true));
