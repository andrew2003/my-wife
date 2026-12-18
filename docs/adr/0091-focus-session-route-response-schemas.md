# ADR 0091: Every focus session route has a response schema

Status: accepted (2026-12-18). #1040.

## Context

The focus screen calls eight routes of schedule and monitor. Pause, resume, start and the open ticket had response schemas; `GET /sessions/active`, `GET /sessions/:id`, `POST /sessions/:id/stop`, `POST /monitor/sessions/:id/end`, `POST /monitor/breaks/start`, `POST /monitor/breaks/end`, `POST /monitor/heartbeat` and `POST /monitor/reasons` did not, so the route-contract test could not check them.

## Decision

New schemas in `packages/contracts`, each describing the answer the service already gives (no behaviour change):

- schedule: `ActiveSessionResponseSchema`, `GetSessionResponseSchema`, `StopSessionResponseSchema`. All answer `data.session` (`SessionViewSchema`); refusal 404 `schedule.session_not_found`.
- monitor: `MonitorEndSessionResponseSchema` (`sessionId`, `endedAt`), `MonitorBreakResponseSchema` for break start and end (`breakId`, `allowedUntil`), `HeartbeatResponseSchema` (`nudges[]` with `signal` and `messageKey`), `GiveReasonResponseSchema` (`ticketId`, `state`, `scoredAs`, optional `messageKey`).

The gateway route-contract test lists each route with its schema and a fixture. The schedule and monitor tests validate real responses against the schemas.

## Consequences

`POST /monitor/breaks/end` is now in the route table. Additive only; no existing schema changed.
