# ADR 0046: occurrence per block on the day timetable route

Status: accepted (2026-12-16). Implements issue #799 (gaps B-08, B-37 and B-41 in `docs/web-data-map.md`; decisions Q-S, Q-T, Q-U of MW-271).

## Context

`GET /timetable-rows/day/:date` returned the timetable rows of a weekday. The schedule screen also needs, for each block of a date, the state, the id that `finish-early`, `leave` and sessions take, the lateness, and for routine blocks the check-in kind and reminder time. Timetable rows and plan tasks are two unlinked stores.

## Decision

Add to `packages/contracts/src/schedule/api.ts`: `BlockStateSchema` (`done`, `missed`, `in_progress`, `upcoming`, `finished_early`, `leave_requested`, `leave_granted`), `BlockCheckinKindSchema` (`wake_photo`, `button`, `reminder_only`, `none`), `DayBlockOccurrenceSchema`, `DayBlockSchema` and `DayTimetableResponseSchema`.

Each block keeps its row fields (local `HH:MM` `start` and `end`) and gains an `occurrence` object: `id` (plan task id or `<routineId>:<date>`, null when none), `state`, `startsAt` and `endsAt` (UTC), `minutesLate` (whole minutes, null when not applicable) and `routine` (`routineId`, `checkinKind`, `reminderAt` in UTC, or null).

Rules, decided by code in `services/schedule/src/day-blocks.ts` with the time passed in:

- A task block links to the plan task of that day with the same window (same title preferred). There is no stored link between rows and tasks.
- A granted leave gives `leave_granted`. A task done after a session stopped before its planned end gives `finished_early`. Lateness is the first session start (or now, while a planned task sits unstarted inside its window) minus the block start.
- With no task, or a planned one, the clock decides: before the start `upcoming`, inside the window `in_progress`, after the end `missed`.
- A routine block is matched by time: wake-up by the wake time, bedtime by the sleep start, a meal by overlap with its window. A routine at `off` gives `routine: null`. Check-in kind: level `remind` is `reminder_only`; otherwise wake-up `wake_photo`, meals `button`, bedtime `none`. A check-in gives `done` with its lateness; a routine that asks for a check-in and got none is `missed` after the end; one that does not is `done` after the end.

## Consequences

- Additive: existing row fields stay.
- `finished_early` is judged by the latest-ended session of the task: an earlier early stop does not count once a later session ran to its planned end.
- A routine that asks for no check-in (`none`, `reminder_only`) shows `done` after its end. This is a display rule, not confirmed by evidence.
- `missed` for a row with no plan task, or a planned task left unstarted, is a display label only. It is never a fault point; faults rest on the hard facts handled by `rules`.
- `leave_requested` is reserved and unused: a leave is granted at once, so no rule yields it.
- Known gap: meal matching uses the weekday meal windows; weekend meal-window overrides are not applied.
