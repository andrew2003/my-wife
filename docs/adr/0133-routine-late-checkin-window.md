# ADR 0133: Check-in window on `routine.late_detected`

Status: accepted (2026-12-22). #1407.

## Context

Spec 12 compares the evidence of a `routine_missed` fault with the check-in window plus grace. `routine.late_detected` carried only the deadline instant, so `rules` could accept nothing but evidence stamped exactly then. `rules` cannot rebuild the window itself: the routine kind `meal` does not say which meal it was, and the window and grace in force belong to `schedule`.

## Decision

`routine.late_detected` in `packages/contracts/src/schedule/events.ts` gains one optional field.

| Field | Meaning |
| --- | --- |
| `checkinWindow` | `{ from, to }`, both ISO date and time. `from` is the start of the check-in window of that day; `to` is its end plus the routine's grace |

- `schedule` sends it with `routine_missed`. Wake-up and bedtime do not need it: `rules` derives their period from `occurredAt` and `minutesLate`.
- `rules` stores it as the fault's evidence period. An event without it, or with `from` after `to`, keeps the instant of the fault, as before.
- `schemaVersion` stays 1, because the field is optional.

## Consequences

- Stored and in-flight events stay valid. Faults already opened from them keep the instant; they are not rewritten, because a fault is scored with what was known when it happened.
- A consumer that does not know the field drops it.
- Deploy `rules` and `schedule` in either order. A new event read by an old `rules` behaves as before.
