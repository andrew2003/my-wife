-- Structured memory: facts about a user with their source and creation time. `model_proposal`
-- rows are unconfirmed LLM proposals and `summary` rows conversation summaries; neither is shown
-- in the memory editor.
CREATE TABLE "ai"."memory" (
  "id" text PRIMARY KEY,
  "user_id" text NOT NULL,
  "fact" text NOT NULL,
  "source" text NOT NULL,
  "created_at" timestamptz NOT NULL
);
CREATE INDEX "memory_user_created_idx" ON "ai"."memory" ("user_id", "created_at" DESC);

GRANT SELECT, INSERT, UPDATE, DELETE ON "ai"."memory" TO ai_app;

ALTER TABLE "ai"."memory" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ai"."memory" FORCE ROW LEVEL SECURITY;
CREATE POLICY user_isolation ON "ai"."memory"
  USING ("user_id" = current_setting('app.user_id', true))
  WITH CHECK ("user_id" = current_setting('app.user_id', true));
