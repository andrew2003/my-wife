-- The email of the linked Google account, sealed (AES-256-GCM). Links made before this stay empty.
ALTER TABLE "sync"."link" ADD COLUMN "account_email_enc" text;
