-- Pauses of monitoring, so that a restored reason ticket does not escalate during one that began
-- before a restart (spec 21).
CREATE TABLE "monitor"."monitoring_break" (
  "id" text PRIMARY KEY,
  "user_id" text NOT NULL,
  "rev" integer NOT NULL,
  "pause" jsonb NOT NULL
);
