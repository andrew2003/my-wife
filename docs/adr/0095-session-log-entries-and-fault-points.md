# ADR 0095: Session log entries for every end and silence, with fault points

Status: accepted (2026-12-18). #1150, MW-472, gap B-19. Builds on ADR 0093 and ADR 0094.

## Context

The session summary (ADR 0093) logged one generic `session_ended` entry and no silence. The focus screen needs a distinct entry when a pomodoro finishes, when every pomodoro of the block is finished, when the user finishes early, when the user stops with a reason (ADR 0094), and when a reason ticket expires in silence. Reason and silence entries show the fault points they cost.

## Decision

- `SessionLogKindSchema` gains `silence`, `pomodoro_finished`, `all_pomodoros_finished`, `finished_early` and `stopped_with_reason`. `session_ended` stays as the entry used when schedule cannot be asked.
- A log entry gains an optional `faultPoints` (integer, at least 0). It is set on `reason_given` and `silence` entries: the points of the rules fault whose `signalRef` equals the ticket's, or 0 when rules has none. The total `faultPoints` of the summary is unchanged.
- Monitor reads the end of the session from schedule (`GET /sessions/:id`: `endedAt`, `plannedEndAt`, `pomodoroIndex`, `pomodoroCount`, `stopReason`). The end entry is `stopped_with_reason` when a stop reason is stored, else `all_pomodoros_finished` or `pomodoro_finished` when the session ran to its planned end (the last pomodoro of the block or an earlier one), else `finished_early`. The classification is code, never a model.
- A ticket in state `expired` adds a `silence` entry at its `expiredAt`.
- Messages stay locale keys (`monitor.log.*`) in `vi` and `en`.

## Consequences

Additive only. If schedule cannot be asked the end entry falls back to `session_ended`; the route does not fail. Faults without a `signalRef` in the reader answer count only in the total.
