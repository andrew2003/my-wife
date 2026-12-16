# ADR 0048: weekly review of the open week, notes and fault scale

Status: accepted (2026-12-16). Implements issue #801 (gaps B-43 and B-14 in `docs/web-data-map.md`).

## Context

`GET /weeks/:id/review` refused a week that was still running (409 `schedule.review_not_ready`), had no response schema, and lacked late count, focus minutes, planned count per day, the fault scale maximum, the clean-week streak and the review notes the review tab shows.

## Decision

- Add `packages/contracts/src/schedule/review.ts`: `WeeklyReviewSchema`, `ReviewNoteSchema`, `WeeklyReviewResponseSchema`. The existing fields keep their shape; new fields are additive: `open`, `tasks.perDay` (seven entries with `planned` and `completed`), `late.count`, `focus.minutes`, `faults.scaleMax`, `faults.cleanWeekStreak`, `notes.wentWell` and `notes.watchOut`.
- The route no longer answers 409 for an open week. It returns the week so far with `open: true`. A week that does not exist or belongs to another user still gives 404.
- New setting `fault.week_scale_max` (default 10, scope user, owner rules) in the registry and `docs/spec/02-defaults.md`. It is read per request; an invalid value falls back to the default.
- Late count is the number of non-waived faults of type `late_start` or `wake_late` recorded in the week (hard facts only).
- Focus minutes are the ended work sessions that started in the week, rounded to whole minutes.
- Clean-week streak counts consecutive finished weeks with no fault points, from the reviewed week when it is over, otherwise from the week before. A missing, unfinished or faulty week stops the count.
- Notes are chosen by code from these numbers and are `{ messageKey, params }`. Keys: `schedule.review.well.{all_done,no_faults,clean_streak}` and `schedule.review.watch.{tasks_unfinished,late,faults,faults_at_max,overspent,estimates_overran}`. Locale strings are added by the web issue, not here.

## Consequences

- The review ignores the user's time zone when it groups by day (UTC dates), as before.
- Faults in this service are copies kept from events; the weekly total is not recomputed by `rules`.
- The web review screen can drop its local zod shape and use `WeeklyReviewResponseSchema`.
