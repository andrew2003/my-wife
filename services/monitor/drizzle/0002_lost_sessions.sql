-- What late_start needs to know about a session lost in a restart (spec 12): whether it reports
-- heartbeats, the first boot that no longer held it, and the latest heartbeat heard since.
ALTER TABLE "monitor"."session_start" ADD COLUMN "heartbeats" boolean;
ALTER TABLE "monitor"."session_start" ADD COLUMN "lost_at" timestamptz;
ALTER TABLE "monitor"."session_start" ADD COLUMN "last_sign_at" timestamptz;
