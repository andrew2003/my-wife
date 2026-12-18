-- The bounded memo of the test mail of a bank account (ADR 0088). Untrusted email text.
ALTER TABLE "ingest"."bank_mail_setting" ADD COLUMN "test_read_memo" text;
