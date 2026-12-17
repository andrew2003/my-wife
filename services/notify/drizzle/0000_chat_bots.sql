-- Per-user chat bots and their links (ADR 0022, ADR 0068). Tokens are sealed, webhook secrets and
-- link codes are stored only as keyed hashes.
CREATE TABLE "notify"."telegram_bot" (
  "user_id" text PRIMARY KEY,
  "username" text NOT NULL,
  "sealed_token" text NOT NULL,
  "secret_index" text NOT NULL,
  "code_hash" text,
  "code_expires_at" timestamp with time zone,
  "code_chat_id" text,
  "code_attempts" integer NOT NULL DEFAULT 0,
  -- The daily attempt budget; saving new credentials leaves it alone.
  "window_started_at" timestamp with time zone,
  "window_attempts" integer NOT NULL DEFAULT 0,
  "created_at" timestamp with time zone NOT NULL
);
CREATE UNIQUE INDEX "telegram_bot_secret_idx" ON "notify"."telegram_bot" ("secret_index");

CREATE TABLE "notify"."discord_bot" (
  "user_id" text PRIMARY KEY,
  "application_id" text NOT NULL,
  "public_key" text NOT NULL,
  "sealed_token" text NOT NULL,
  "secret_index" text NOT NULL,
  "code_hash" text,
  "code_expires_at" timestamp with time zone,
  "code_chat_id" text,
  "code_attempts" integer NOT NULL DEFAULT 0,
  -- The daily attempt budget; saving new credentials leaves it alone.
  "window_started_at" timestamp with time zone,
  "window_attempts" integer NOT NULL DEFAULT 0,
  "created_at" timestamp with time zone NOT NULL
);
CREATE UNIQUE INDEX "discord_bot_secret_idx" ON "notify"."discord_bot" ("secret_index");

CREATE TABLE "notify"."channel_link" (
  "user_id" text NOT NULL,
  "channel" text NOT NULL,
  "external_id" text NOT NULL,
  PRIMARY KEY ("user_id", "channel")
);

-- Row-level security (spec 40 section 5). A request names its user; a webhook does not know the
-- user yet, so it may read only the row of the secret or chat it presents.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'notify_app') THEN
    CREATE ROLE notify_app NOLOGIN;
  END IF;
EXCEPTION WHEN duplicate_object THEN
  NULL; -- another migration run created it first
END
$$;
DO $$
BEGIN
  GRANT notify_app TO CURRENT_USER;
EXCEPTION
  WHEN insufficient_privilege OR invalid_grant_operation THEN
    RAISE WARNING 'could not grant notify_app to %: %', CURRENT_USER, SQLERRM;
END
$$;
GRANT USAGE ON SCHEMA "notify" TO notify_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON
  "notify"."telegram_bot",
  "notify"."discord_bot",
  "notify"."channel_link"
TO notify_app;

ALTER TABLE "notify"."telegram_bot" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "notify"."telegram_bot" FORCE ROW LEVEL SECURITY;
CREATE POLICY user_isolation ON "notify"."telegram_bot"
  USING ("user_id" = current_setting('app.user_id', true)
    OR "secret_index" = current_setting('app.secret_index', true))
  WITH CHECK ("user_id" = current_setting('app.user_id', true));

ALTER TABLE "notify"."discord_bot" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "notify"."discord_bot" FORCE ROW LEVEL SECURITY;
CREATE POLICY user_isolation ON "notify"."discord_bot"
  USING ("user_id" = current_setting('app.user_id', true)
    OR "secret_index" = current_setting('app.secret_index', true))
  WITH CHECK ("user_id" = current_setting('app.user_id', true));

ALTER TABLE "notify"."channel_link" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "notify"."channel_link" FORCE ROW LEVEL SECURITY;
CREATE POLICY user_isolation ON "notify"."channel_link"
  USING ("user_id" = current_setting('app.user_id', true)
    OR "external_id" = current_setting('app.external_id', true))
  WITH CHECK ("user_id" = current_setting('app.user_id', true));
