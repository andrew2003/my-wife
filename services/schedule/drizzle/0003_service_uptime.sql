-- "Last alive" heartbeat and the outages it shows, so that no fault rests on a time when the
-- service was not running (spec 12, spec 21 section 5). No user data.
CREATE TABLE "schedule"."service_heartbeat" (
  "id" integer PRIMARY KEY CHECK ("id" = 1),
  "alive_at" timestamptz NOT NULL
);

CREATE TABLE "schedule"."service_outage" (
  "from_at" timestamptz PRIMARY KEY,
  "to_at" timestamptz NOT NULL
);
