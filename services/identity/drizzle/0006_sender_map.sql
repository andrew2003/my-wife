-- The admin-curated bank sender map (spec 11 section 1), kept across restarts. It is global
-- platform data with no user_id, so it has no row-level security.
CREATE TABLE "identity"."sender_map" (
  "sender_key" text PRIMARY KEY,
  "sender_address" text NOT NULL,
  "dkim_domain" text NOT NULL
);
