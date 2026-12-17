-- Bank-mail settings per bank account and the state of its test-transaction check (MW-382).
CREATE TABLE "ingest"."bank_mail_setting" (
  "user_id" text NOT NULL,
  "bank_account_id" text NOT NULL,
  "bank_bin" text NOT NULL,
  "sender_key" text NOT NULL,
  "sender_address" text NOT NULL,
  "bank_account_hint" text NOT NULL,
  "expect_mail" boolean NOT NULL,
  "test_state" text NOT NULL,
  "test_started_at" timestamp with time zone,
  "test_hint" text,
  PRIMARY KEY ("user_id", "bank_account_id")
);
GRANT SELECT, INSERT, UPDATE, DELETE ON "ingest"."bank_mail_setting" TO ingest_app;

ALTER TABLE "ingest"."bank_mail_setting" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ingest"."bank_mail_setting" FORCE ROW LEVEL SECURITY;
CREATE POLICY user_isolation ON "ingest"."bank_mail_setting"
  USING ("user_id" = current_setting('app.user_id', true))
  WITH CHECK ("user_id" = current_setting('app.user_id', true));
