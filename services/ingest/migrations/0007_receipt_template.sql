-- Learned layouts and their counters outlive the process (MW-398). One template per user,
-- sender and fingerprint. Parser data holds label names only, never mail values.
CREATE TABLE "ingest"."receipt_template" (
  "user_id" text NOT NULL,
  "sender_key" text NOT NULL,
  "fingerprint" text NOT NULL,
  "id" text NOT NULL,
  "state" text NOT NULL,
  "version" integer NOT NULL,
  "parser_data" jsonb NOT NULL,
  "match_count" integer NOT NULL,
  "failure_count" integer NOT NULL,
  "history" jsonb NOT NULL,
  PRIMARY KEY ("user_id", "sender_key", "fingerprint")
);

GRANT SELECT, INSERT, UPDATE, DELETE ON "ingest"."receipt_template" TO ingest_app;

ALTER TABLE "ingest"."receipt_template" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ingest"."receipt_template" FORCE ROW LEVEL SECURITY;
CREATE POLICY user_isolation ON "ingest"."receipt_template"
  USING ("user_id" = current_setting('app.user_id', true))
  WITH CHECK ("user_id" = current_setting('app.user_id', true));
