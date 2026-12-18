# ADR 0093: Focus session summary and faults by session

Status: accepted (2026-12-18). #1037.

## Context

The focus screen shows, after a session, how many distractions it had, how many fault points it cost and a log. Monitor knows the tickets and breaks; rules decides the points. A fault carried no session id, so nobody could sum points by session.

## Decision

- `FaultEntrySchema` gets an optional nullable `sessionId`. The `fault.detected` payload gets an optional `sessionId`, which monitor sets; rules copies it into the entry (older faults have none).
- Rules `GET /faults` accepts `?sessionId=` and lists only the faults of that session.
- New schema `SessionSummaryResponseSchema` for monitor `GET /sessions/:id/summary`: `distractionCount`, `faultPoints`, and `log[]` with `at`, `kind`, `messageKey`, `params`. Messages are locale keys, never text.
- Monitor reads the points from rules through a reader; money and penalty rules stay in rules.

## Consequences

Additive only. If rules cannot be reached the route answers 503 `monitor.summary_unavailable`; it never invents points.
