# ADR 0047: per-day outcome route for a date range

Status: accepted (2026-12-16). Implements issue #800 (gap B-42 in `docs/web-data-map.md`).

## Context

The day strip, the week tab and the month tab of the schedule screen need, for many dates at once, the outcome of each day and (week tab) the per-block occurrences added by ADR 0046.

## Decision

Add `GET /timetable-rows/days?from=YYYY-MM-DD&to=YYYY-MM-DD` to the schedule service. The gateway already forwards `/timetable-rows`. Contracts (`packages/contracts/src/schedule/api.ts`): `DayOutcomeSchema` (`all_done`, `something_late`, `in_progress`, `nothing_yet`), `DaysQuerySchema`, `DayOutcomeEntrySchema` (`date`, `dayOff`, `outcome`, `blocks` as in ADR 0046) and `DaysResponseSchema`.

The range is local calendar dates of the user (`calendar.time_zone`), inclusive. It is rejected with 400 `schedule.invalid_request` when a date is malformed, `from` is after `to`, or the span exceeds the new setting `schedule.days_range_max_days` (default 42, six weeks, enough for a month grid).

The outcome is decided by code (`services/schedule/src/day-outcome.ts`) from the block states of ADR 0046, with the time passed in:

- `something_late`: a block is `missed`, or a `done` / `finished_early` block started or checked in more than `monitor.late_start_grace_minutes` after its start.
- otherwise `all_done`: every counted block is `done` or `finished_early`.
- otherwise `in_progress`: a block is running, or some are finished and the rest are still ahead.
- otherwise `nothing_yet` (also a day with no blocks, a day off, or only leave blocks).

Granted leave blocks are neutral: they are not counted.

## Consequences

- Additive; the day route is unchanged.
- The outcome is a display label. Faults and penalties still rest on the hard facts handled by `rules`.
- `in_progress` for a past day cannot occur: past blocks are `done` or `missed`.
