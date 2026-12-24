-- Vectors of conversation summaries for semantic retrieval (spec 30 section 1). One row per summary
-- and embedding model; the length depends on the model, so the column names none. They are deleted
-- with their memory.
CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE "ai"."memory_embedding" (
  "memory_id" text NOT NULL REFERENCES "ai"."memory" ("id") ON DELETE CASCADE,
  "user_id" text NOT NULL,
  "model" text NOT NULL,
  "embedding" vector NOT NULL,
  PRIMARY KEY ("memory_id", "model")
);
CREATE INDEX "memory_embedding_user_idx" ON "ai"."memory_embedding" ("user_id", "model");

GRANT SELECT, INSERT, DELETE ON "ai"."memory_embedding" TO ai_app;

ALTER TABLE "ai"."memory_embedding" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ai"."memory_embedding" FORCE ROW LEVEL SECURITY;
CREATE POLICY user_isolation ON "ai"."memory_embedding"
  USING ("user_id" = current_setting('app.user_id', true))
  WITH CHECK ("user_id" = current_setting('app.user_id', true));
