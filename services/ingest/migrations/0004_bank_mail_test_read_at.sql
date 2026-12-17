-- When the test receipt of a bank account was read (ADR 0081).
ALTER TABLE "ingest"."bank_mail_setting" ADD COLUMN "test_read_at" timestamp with time zone;
