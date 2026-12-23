-- Fault signals whose end `rules` has not been told yet, so that a restart does not lose the end
-- (spec 12, ADR 0137). A row is deleted once the end is sent.
CREATE TABLE "monitor"."open_signal" (
  "signal_ref" text PRIMARY KEY,
  "user_id" text NOT NULL,
  "session_id" text NOT NULL,
  "signal" text NOT NULL,
  "occurred_at" timestamptz NOT NULL,
  "block_ends_at" timestamptz,
  "ended_at" timestamptz
);
