-- A receipt read as a test transaction is remembered, so a redelivery is not booked (MW-411).
ALTER TABLE "ingest"."receipt" ADD COLUMN "test_read" boolean NOT NULL DEFAULT false;
CREATE UNIQUE INDEX "receipt_test_ref_uq" ON "ingest"."receipt" ("user_id", "bank_transaction_ref")
  WHERE "test_read";
