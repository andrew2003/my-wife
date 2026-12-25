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

## Amendment (2026-12-25, #1813): a stop with no reason

`POST /sessions/:id/stop` with no reason ends the session early while its task stays open, which was also read as finished early.

- `schedule` now sends `endedByCarryOver: true` for such a stop too. The field means "this end before the planned end is not finished early"; the name is kept, so the schema does not change.
- A stop with a reason is unchanged. So is "finished early", which completes the task before it stops the session and is therefore not marked.
- The day block does not read the bare-stop mark: the task stays in progress, and finishing it later still reads finished early.
- `monitor` logs the marked end as `session_ended`, as above.
