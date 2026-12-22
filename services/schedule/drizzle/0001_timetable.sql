-- Timetable rows, removed rows (past days keep them) and days off, kept across restarts
-- (spec 60 section 6).
CREATE TABLE "schedule"."timetable_row" (
  "user_id" text NOT NULL,
  "id" text NOT NULL,
  "seq" bigserial NOT NULL,
  "data" jsonb NOT NULL,
  PRIMARY KEY ("user_id", "id")
);

CREATE TABLE "schedule"."timetable_removed_row" (
  "user_id" text NOT NULL,
  "id" text NOT NULL,
  "seq" bigserial NOT NULL,
  "data" jsonb NOT NULL,
  PRIMARY KEY ("user_id", "id")
);

CREATE TABLE "schedule"."timetable_day_off" (
  "user_id" text NOT NULL,
  "date" text NOT NULL,
  PRIMARY KEY ("user_id", "date")
);

GRANT SELECT, INSERT, UPDATE, DELETE ON
  "schedule"."timetable_row", "schedule"."timetable_removed_row", "schedule"."timetable_day_off"
TO schedule_app;
GRANT USAGE ON SEQUENCE
  "schedule"."timetable_row_seq_seq", "schedule"."timetable_removed_row_seq_seq"
TO schedule_app;

-- Row-level security (spec 40 section 5): every statement runs as schedule_app with app.user_id set.
ALTER TABLE "schedule"."timetable_row" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "schedule"."timetable_row" FORCE ROW LEVEL SECURITY;
CREATE POLICY user_isolation ON "schedule"."timetable_row"
  USING ("user_id" = current_setting('app.user_id', true))
  WITH CHECK ("user_id" = current_setting('app.user_id', true));
ALTER TABLE "schedule"."timetable_removed_row" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "schedule"."timetable_removed_row" FORCE ROW LEVEL SECURITY;
CREATE POLICY user_isolation ON "schedule"."timetable_removed_row"
  USING ("user_id" = current_setting('app.user_id', true))
  WITH CHECK ("user_id" = current_setting('app.user_id', true));
ALTER TABLE "schedule"."timetable_day_off" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "schedule"."timetable_day_off" FORCE ROW LEVEL SECURITY;
CREATE POLICY user_isolation ON "schedule"."timetable_day_off"
  USING ("user_id" = current_setting('app.user_id', true))
  WITH CHECK ("user_id" = current_setting('app.user_id', true));
