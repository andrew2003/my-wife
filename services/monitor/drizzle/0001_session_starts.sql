-- When each monitoring session started and ended, so that a restart does not raise late_start for
-- a block the user started on time (spec 12).
CREATE TABLE "monitor"."session_start" (
  "session_id" text PRIMARY KEY,
  "user_id" text NOT NULL,
  "started_at" timestamptz,
  "ended_at" timestamptz
);
