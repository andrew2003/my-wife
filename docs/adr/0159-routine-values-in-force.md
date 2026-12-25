# ADR 0159: the routine view carries the values in force and the held changes

Status: accepted (2026-12-25). #1741.

## Context

Loosening a committed routine waits for the next week, and a moved time can stay until tonight or tomorrow (#1733, #1735). `RoutineViewSchema` returned only the user's choice (`time`, `commit`), so no client could show what is enforced now or when the choice takes over.

## Decision

- `RoutineViewSchema` gains two required fields, returned by `GET /api/routines` and by `POST` and `PUT` on a routine.
  - `inForce`: `time`, `method`, `graceMinutes`, `faultWeight` as enforced at the read instant, at every level.
  - `heldChanges`: `{ field, effectiveFrom }` for each of those four values that differs from the choice; `[]` when none. `field` is `time`, `method`, `graceMinutes` or `faultWeight`, in that order.
- `effectiveFrom` is per field: the last end of a hold before which another value still applies. A bedtime can be kept both for a night and for the week.
- `time` and `commit` keep their meaning, the user's choice, so that saving an unrelated edit does not overwrite it.
- `schedule` computes both from the stored holds. No rule, verdict or event changes.

## Consequences

- Clients show `inForce` as the current obligation and edit `time` and `commit`. They never compute the date or decide what is looser.
- The new value of a held field is read from `time` or `commit`.
- Both fields are required, so typed fixtures of the view must carry them.
