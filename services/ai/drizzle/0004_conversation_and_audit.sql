-- Chat history (spec 30 section 1) and the tool audit log (section 2). Chat text and tool
-- arguments are user content: only AES-256-GCM ciphertext is stored, and secret_key_id names the
-- master key that sealed it. `seq` keeps the order of turns that share one time.
CREATE TABLE "ai"."conversation_turn" (
  "id" text PRIMARY KEY,
  "seq" bigserial NOT NULL,
  "user_id" text NOT NULL,
  "role" text NOT NULL,
  "mood" text,
  "secret_key_id" text NOT NULL,
  "sealed" text NOT NULL,
  "created_at" timestamptz NOT NULL
);
CREATE INDEX "conversation_turn_user_seq_idx" ON "ai"."conversation_turn" ("user_id", "seq");

CREATE TABLE "ai"."audit_log" (
  "id" text PRIMARY KEY,
  "seq" bigserial NOT NULL,
  "user_id" text NOT NULL,
  "tool" text NOT NULL,
  "outcome" text NOT NULL,
  "secret_key_id" text,
  "sealed_args" text,
  "at" timestamptz NOT NULL
);
CREATE INDEX "audit_log_user_seq_idx" ON "ai"."audit_log" ("user_id", "seq");

GRANT SELECT, INSERT, DELETE ON "ai"."conversation_turn" TO ai_app;
-- The audit log is append-only for the service.
GRANT SELECT, INSERT ON "ai"."audit_log" TO ai_app;
GRANT USAGE ON SEQUENCE "ai"."conversation_turn_seq_seq", "ai"."audit_log_seq_seq" TO ai_app;

ALTER TABLE "ai"."conversation_turn" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ai"."conversation_turn" FORCE ROW LEVEL SECURITY;
CREATE POLICY user_isolation ON "ai"."conversation_turn"
  USING ("user_id" = current_setting('app.user_id', true))
  WITH CHECK ("user_id" = current_setting('app.user_id', true));
-- The summary job has to find the users that have turns; it may read, never write.
CREATE POLICY summary_sweep ON "ai"."conversation_turn" FOR SELECT
  USING (current_setting('app.summary_sweep', true) = 'on');

ALTER TABLE "ai"."audit_log" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ai"."audit_log" FORCE ROW LEVEL SECURITY;
CREATE POLICY user_isolation ON "ai"."audit_log"
  USING ("user_id" = current_setting('app.user_id', true))
  WITH CHECK ("user_id" = current_setting('app.user_id', true));
