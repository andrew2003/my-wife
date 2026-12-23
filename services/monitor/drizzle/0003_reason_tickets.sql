-- Reason tickets with their urgent message, so that a restart does not report a late block again
-- or lose a ticket's state and deadline (spec 12).
CREATE TABLE "monitor"."reason_ticket" (
  "signal_ref" text PRIMARY KEY,
  "user_id" text NOT NULL,
  "rev" integer NOT NULL,
  "ticket" jsonb NOT NULL,
  "urgent" jsonb
);
