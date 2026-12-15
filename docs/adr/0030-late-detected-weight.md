# ADR 0030: optional weight on `routine.late_detected`

Status: accepted (2026-12-15). Implements issue #635 (`docs/spec/22-routines.md`, section 1).

## Context

A committed routine has its own fault weight (`routine.commit.<routine>`) that wins over the global `fault.weight.*` keys. `fault.detected` already carries an optional `weight` (ADR 0028), but `routine.late_detected`, the event `schedule` emits for `wake_late`, `bedtime_missed` and `routine_missed`, had no way to pass it on, so the weight set for dinner could not reach `rules`.

## Decision

`routine.late_detected` gains an optional non-negative integer `weight`. `schedule` always sets it to the resolved weight of the routine.

## Consequences

- Additive and backward compatible: existing events stay valid and consumers that ignore it keep working.
- The consumer that turns the event into `fault.detected` copies it to the `weight` field there.
