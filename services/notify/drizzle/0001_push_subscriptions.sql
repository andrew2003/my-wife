-- Web push subscriptions, one row per user and device (ADR 0069). Endpoint and keys are sealed;
-- only a keyed hash of the endpoint is searchable.
CREATE TABLE "notify"."push_subscription" (
  "id" text PRIMARY KEY,
  "user_id" text NOT NULL,
  "endpoint_index" text NOT NULL,
  "sealed" text NOT NULL,
  "created_at" timestamp with time zone NOT NULL
);
CREATE UNIQUE INDEX "push_subscription_endpoint_idx"
  ON "notify"."push_subscription" ("user_id", "endpoint_index");

GRANT SELECT, INSERT, UPDATE, DELETE ON "notify"."push_subscription" TO notify_app;

ALTER TABLE "notify"."push_subscription" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "notify"."push_subscription" FORCE ROW LEVEL SECURITY;
CREATE POLICY user_isolation ON "notify"."push_subscription"
  USING ("user_id" = current_setting('app.user_id', true))
  WITH CHECK ("user_id" = current_setting('app.user_id', true));
