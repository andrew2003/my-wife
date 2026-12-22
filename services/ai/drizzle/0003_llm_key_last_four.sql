-- Last four characters of a key, taken when it is saved, so a screen can tell keys apart without
-- the key being opened (ADR 0140). Keys saved earlier stay NULL: there is no backfill.
ALTER TABLE "ai"."llm_key"
  ADD COLUMN "last_four" text
  CONSTRAINT "llm_key_last_four_len" CHECK (char_length("last_four") = 4);
