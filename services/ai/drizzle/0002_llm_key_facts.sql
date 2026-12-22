-- Outcome of the last test call of a key and the model list the provider gave (ADR 0135). A list is
-- kept with the time it was fetched. No key material is added.
ALTER TABLE "ai"."llm_key"
  ADD COLUMN "last_test_at" timestamptz,
  ADD COLUMN "last_test_result" text,
  ADD COLUMN "models" jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN "models_fetched_at" timestamptz;
