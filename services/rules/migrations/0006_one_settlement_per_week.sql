-- One weekly penalty and one reward per user and first day, whatever the week id (MW-722).
-- Weeks already settled twice keep their rows, money and audit trail: the extra rows are only
-- marked so that the constraint can be built. The row that charged or paid stays the original.
ALTER TABLE "rules"."weekly_penalty" ADD COLUMN "repeated_week" boolean NOT NULL DEFAULT false;
ALTER TABLE "rules"."reward_week" ADD COLUMN "repeated_week" boolean NOT NULL DEFAULT false;

-- The owner of the tables must see every user's rows to mark them.
ALTER TABLE "rules"."weekly_penalty" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "rules"."reward_week" NO FORCE ROW LEVEL SECURITY;

UPDATE "rules"."weekly_penalty" AS w SET "repeated_week" = true
FROM (
  SELECT "user_id", "week_id", row_number() OVER (
    PARTITION BY "user_id", "first_day"
    ORDER BY ("record"->>'penaltyId') IS NULL, "record"->>'computedAt', "week_id"
  ) AS n
  FROM "rules"."weekly_penalty"
) AS ranked
WHERE w."user_id" = ranked."user_id" AND w."week_id" = ranked."week_id" AND ranked.n > 1;

UPDATE "rules"."reward_week" AS w SET "repeated_week" = true
FROM (
  SELECT "user_id", "week_id", row_number() OVER (
    PARTITION BY "user_id", "first_day"
    ORDER BY ("record"->>'published') DESC, ("record"->>'unlocked') DESC, "week_id"
  ) AS n
  FROM "rules"."reward_week"
) AS ranked
WHERE w."user_id" = ranked."user_id" AND w."week_id" = ranked."week_id" AND ranked.n > 1;

ALTER TABLE "rules"."weekly_penalty" FORCE ROW LEVEL SECURITY;
ALTER TABLE "rules"."reward_week" FORCE ROW LEVEL SECURITY;

CREATE UNIQUE INDEX "weekly_penalty_one_per_first_day"
  ON "rules"."weekly_penalty" ("user_id", "first_day") WHERE NOT "repeated_week";
CREATE UNIQUE INDEX "reward_week_one_per_first_day"
  ON "rules"."reward_week" ("user_id", "first_day") WHERE NOT "repeated_week";
