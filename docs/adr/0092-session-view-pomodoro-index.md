# ADR 0092: The session view carries the pomodoro index and count

Status: accepted (2026-12-18). #1039, MW-434.

## Context

The focus screen shows "pomodoro 2 of 4" for the block being worked. The session view had no such fields.

## Decision

`SessionViewSchema` gains `pomodoroIndex` and `pomodoroCount` (positive integers, default 1). schedule fixes them when the session starts: the count is the block length (`estimatedMinutes` of the task) divided by `schedule.pomodoro_work_minutes`, rounded up, at least 1; the index is the number of earlier completed sessions of the task plus one. The count is never below the index. Both are stored with the session, so a later settings change does not move them.

## Consequences

Additive only; the defaults keep older stored sessions valid.
