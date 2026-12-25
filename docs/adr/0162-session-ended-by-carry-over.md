# ADR 0162: a session ended by a carry-over is not finished early

Status: accepted (2026-12-25). #1795.

## Context

The day-end job, and the answer to a carry-over question, end a session that is still open (#1789). Such a session ends before its planned end with no stop reason, which is also what "finish early" looks like. The session log of `monitor` and the day block of `schedule` both said the user finished early.

## Decision

- `SessionViewSchema` gets an optional `endedByCarryOver`. `schedule` sends `true` only when a carry-over cut the session before its planned end, and omits the field otherwise.
- `schedule` does not read such a session as finished early in the day block.
- `monitor` logs it with the existing `session_ended` entry instead of `finished_early`.

## Consequences

- No new log kind or locale key; the web needs no change.
- The field is optional, so existing clients and fixtures stay valid.
- Like the sessions themselves, the mark does not survive a restart of `schedule`.
