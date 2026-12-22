# ADR 0131: No running session is a 200 answer of `GET /sessions/active`

Status: accepted (2026-12-22). #1361.

## Context

The focus screen asks `GET /sessions/active?taskId=` for the current block and for tasks in progress, and most of the time no session is running. The route answered 404 `schedule.session_not_found` (ADR 0091). The web handled it, but the browser still recorded a failed request on `/monitor` and `/schedule/focus` whenever a block was current without a session. The end-to-end screen checks failed on every day but Sunday, when the demo timetable has no deep work block.

The web cannot avoid the call: the checklist does not say which tasks have a session.

## Decision

- `GET /sessions/active` answers 200 with `data.session: null` when no session is running, also when `taskId` is missing.
- `ActiveSessionResponseSchema.data.session` becomes nullable. `GetSessionResponseSchema`, `StopSessionResponseSchema` and `StartSessionResponseSchema` keep a required session.
- `GET /sessions/:id` and `POST /sessions/:id/stop` still answer 404 for an unknown session.

## Consequences

A change in behaviour of one route. Its only caller in the product is the web, updated in the same pull request.
