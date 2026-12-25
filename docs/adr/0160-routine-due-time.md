# ADR 0160: the routine view carries the time grace counts from

Status: accepted (2026-12-25). #1762. Extends ADR 0159.

## Context

The grace of a meal counts from the end of its window, the grace of every other routine from its time. `RoutineInForceSchema` carried only `time`, the window start, so the Commit note on a meal card named too early a deadline.

## Decision

- `inForce` gains one required field, `dueTime`: the local time the grace counts from. It is the window end in force for a meal, otherwise `inForce.time`.
- `dueTime` is not a held field. It follows the time in force, so `heldChanges` is unchanged.
- `schedule` computes it. No deadline, verdict or event changes.

## Consequences

- Clients name deadlines from `inForce.dueTime` and need no rule by routine kind.
- The field is required, so typed fixtures of the view must carry it.
