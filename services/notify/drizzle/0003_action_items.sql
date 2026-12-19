-- Action items and what notify knows about them (spec 31 section 4): the messaged time, the
-- digest flags and the resolved time, so the To do facts survive a restart. A resolved item keeps
-- its row for the done-today count.
CREATE TABLE "notify"."action_item" (
  "user_id" text NOT NULL,
  "item_key" text NOT NULL,
  "seq" bigserial NOT NULL,
  "item" jsonb NOT NULL,
  "messaged" boolean NOT NULL,
  "due_reminded" boolean NOT NULL,
  "messaged_at" timestamp with time zone,
  "resolved_at" timestamp with time zone,
  PRIMARY KEY ("user_id", "item_key")
);

GRANT SELECT, INSERT, UPDATE, DELETE ON "notify"."action_item" TO notify_app;
GRANT USAGE ON SEQUENCE "notify"."action_item_seq_seq" TO notify_app;

ALTER TABLE "notify"."action_item" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "notify"."action_item" FORCE ROW LEVEL SECURITY;
CREATE POLICY user_isolation ON "notify"."action_item"
  USING ("user_id" = current_setting('app.user_id', true))
  WITH CHECK ("user_id" = current_setting('app.user_id', true));
