# ADR 0161: read one task by id

Status: accepted (2026-12-25). #1297.

## Context

The focus screen is opened by a session or task id. Tasks could only be listed by day, so a session that runs past local midnight left the screen without the title, window and monitoring of its task.

## Decision

- `schedule` answers `GET /tasks/:id` with `{ task: TaskSchema }` (`GetTaskResponseSchema`), for a task of any day owned by the caller.
- An unknown id and another user's task both answer 404 `schedule.task_not_in_plan`; no user answers 401.
- The gateway already forwards `/tasks`; the route is added to the route-contract test.

## Consequences

- Clients need not guess the day of a task.
- `/tasks/check-ins` and `/tasks/subtasks` are static routes and keep precedence over the id.
