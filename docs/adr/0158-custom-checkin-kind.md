# ADR 0158: a check-in kind for user routines

Status: accepted (2026-12-25). #1747.

## Context

`routine.checkin_recorded` carries a `kind` from `CheckinKindSchema`, which had none for a routine the user added. Their check-ins were stored but never announced, although check-ins at `track` are recorded for the weekly review (spec 22 section 1).

## Decision

- `CheckinKindSchema` gains `custom`.
- `schedule` publishes `routine.checkin_recorded` with it once per routine and day. `minutesLate` counts the whole minutes past the routine time, as for a wake-up, and is 0 before it.
- As for the other kinds, the event does not name the routine.

## Consequences

- No service consumes `routine.checkin_recorded` today, so no consumer changes. A future consumer built against the older enum would reject the new value.
- The value is also accepted where the API schema uses `CheckinKindSchema`.
