# ADR 0087: the monitoring session follows the focus session

Status: accepted (2026-12-18). Implements #1054 (`docs/spec/20-schedule.md`, section 4; `docs/spec/21-monitor.md`, sections 1, 2 and 4).

## Context

The web app starts and knows one session, the work session of `schedule`, and sends its id to `monitor`. Nothing opened a monitoring session in `monitor`, so breaks, heartbeats and the end answered 404. A pause of the work clock (ADR 0086) was unknown to `monitor`.

## Decision

`monitor` consumes `session.started`, `session.paused`, `session.resumed` and `session.ended`, and keeps a monitoring session with the id of the work session. `packages/contracts` gains one optional field: `session.started.monitoringProfile`, the profile of the task.

- Without the field the profile is `none`, so no hard signal is raised.
- A missing heartbeat counts only after a device reported at least once, for the profiles `camera` and `checklist_only`.
- One session per user stays: a newer work session ends the older monitoring session.
- A schedule pause pauses monitoring until the resume, `resumeBy` or the end of the session. `POST /breaks/end` cannot end it, and it uses none of the break quota of `monitor`.
- In production the four events are read through a durable JetStream consumer, so a pause is not lost while `monitor` is down.
- Because the end of a work session is now what ends monitoring, `schedule` and the dev runner run the session end job every five seconds.

## Consequences

- The web app and the gateway need no new route.
- A work session with no device that ever reported raises no `heartbeat_lost`. Treating a camera that was never turned on as a late start is not decided here.
- Both services keep these sessions in memory until their stores exist.
