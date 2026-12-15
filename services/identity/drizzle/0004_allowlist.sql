-- Sign-in by allowlist (ADR 0024): invitations and magic links are gone.
DROP TABLE IF EXISTS "identity"."invitations";
DROP TABLE IF EXISTS "identity"."login_tokens";

CREATE TABLE "identity"."allowlist" (
  "email" text PRIMARY KEY NOT NULL,
  "added_by" text NOT NULL,
  "added_at" timestamp with time zone NOT NULL
);

-- ALTER TYPE ... ADD VALUE cannot run in a transaction block, and every migration runs in
-- one, so the enum is replaced. An account that was only invited has no account to keep:
-- invited rows become onboarding (they signed in once, setup is unfinished).
ALTER TABLE "identity"."users" ALTER COLUMN "state" TYPE text;
UPDATE "identity"."users" SET "state" = 'onboarding' WHERE "state" = 'invited';
DROP TYPE "identity"."user_state";
CREATE TYPE "identity"."user_state" AS ENUM ('allowed', 'onboarding', 'active', 'closing', 'closed', 'suspended');
ALTER TABLE "identity"."users" ALTER COLUMN "state" TYPE "identity"."user_state" USING "state"::"identity"."user_state";

ALTER TABLE "identity"."users" ADD COLUMN "allowed_event_at" timestamp with time zone;

-- Everyone who already has an account stays allowed to sign in.
INSERT INTO "identity"."allowlist" ("email", "added_by", "added_at")
SELECT lower("email"), 'migration', now() FROM "identity"."users" WHERE "state" <> 'closed'
ON CONFLICT DO NOTHING;
