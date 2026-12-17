-- Receipts, their archived mail and the duplicate history outlive the process (MW-389).
ALTER TABLE "ingest"."receipt"
  ADD COLUMN "sender_key" text,
  ADD COLUMN "source" text,
  ADD COLUMN "llm_read" jsonb,
  ADD COLUMN "steps" jsonb,
  ADD COLUMN "read_attempts" integer,
  ADD COLUMN "mail_kept" boolean NOT NULL DEFAULT false,
  ADD COLUMN "seq" bigint GENERATED ALWAYS AS IDENTITY;

-- Subject and body are sealed with AES-256-GCM before they reach the database.
CREATE TABLE "ingest"."raw_email" (
  "receipt_id" text PRIMARY KEY,
  "user_id" text NOT NULL,
  "message_id" text,
  "sender" text,
  "received_at" timestamp with time zone NOT NULL,
  "size_bytes" integer NOT NULL,
  "dkim_result" text NOT NULL,
  "key_id" text NOT NULL,
  "payload" text NOT NULL
);

GRANT SELECT, INSERT, UPDATE, DELETE ON "ingest"."receipt", "ingest"."raw_email" TO ingest_app;

ALTER TABLE "ingest"."receipt" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ingest"."receipt" FORCE ROW LEVEL SECURITY;
CREATE POLICY user_isolation ON "ingest"."receipt"
  USING ("user_id" = current_setting('app.user_id', true))
  WITH CHECK ("user_id" = current_setting('app.user_id', true));
-- The answer of a template read names only the receipt: that lookup may read that one row.
CREATE POLICY receipt_lookup ON "ingest"."receipt" FOR SELECT
  USING ("id" = current_setting('app.receipt_id', true));

ALTER TABLE "ingest"."raw_email" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ingest"."raw_email" FORCE ROW LEVEL SECURITY;
CREATE POLICY user_isolation ON "ingest"."raw_email"
  USING ("user_id" = current_setting('app.user_id', true))
  WITH CHECK ("user_id" = current_setting('app.user_id', true));
