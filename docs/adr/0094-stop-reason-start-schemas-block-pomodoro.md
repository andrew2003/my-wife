# ADR 0094: Stop reason, start schemas and pomodoro count on the day block

Status: accepted (2026-12-18). #1149, MW-471. Refs MW-274 (#672), owner answer Q-0029 (A).

## Context

The focus screen stops a session with a reason, starts it through `POST /api/sessions/start`, and shows "Pomodoro 1 / 3" on a block that has not started. The stop route took no body, the start route had no schemas in `packages/contracts`, and the day block carried no pomodoro numbers.

## Decision

- `StopSessionRequestSchema`: optional `reason`, one of `ReasonKindSchema` (the web shows the four drawn reasons; "urgent phone call" is sent as `interruption`, "other" carries no text). The body may be empty. schedule stores it on the session; `SessionViewSchema` gains `stopReason` (nullable, default null). The first stop wins: a second stop keeps the first reason. The stop is not a leave request; fault points stay with the existing rules.
- `StartSessionRequestSchema` (`taskId`, optional `durationMinutes`) and `StartSessionResponseSchema` (same shape as the active session response), plus `START_SESSION_ERROR_CODES`. The route is in the gateway route-contract test.
- `DayBlockOccurrenceSchema` gains `pomodoroIndex` and `pomodoroCount` (nullable, default null). For a block with a plan task: index is the number of earlier completed sessions plus one, count is `estimatedMinutes` divided by `schedule.pomodoro_work_minutes`, rounded up, never below the index (the rule of ADR 0092). Routine blocks and blocks with no plan task carry null.

## Consequences

Additive only; defaults keep older payloads valid. The count follows the current setting for a block not yet started; a running session keeps the numbers stored at its start (ADR 0092).
