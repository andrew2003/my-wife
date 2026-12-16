# ADR 0059: task start and complete response schemas

Status: accepted (2026-12-16). Implements issue #851 (gap B-53 of the home screen data map; `docs/spec/60-web.md`, section 5).

## Context

`POST /tasks/start` and `POST /tasks/complete` answer `{ ok, data: { task } }`, but `packages/contracts` had only their request schemas. The web would have had to redeclare the response, and the route-contract test could not validate it.

## Decision

- `packages/contracts/src/schedule/api.ts` adds `StartTaskResponseSchema` and `CompleteTaskResponseSchema`, each `okOrError({ task: TaskSchema })`.
- They are separate schemas, so that one route can change without the other.
- The refusals use the common error shape: `schedule.unauthenticated`, `schedule.invalid_request`, `schedule.task_not_in_plan`, `schedule.task_invalid_state` and `schedule.task_subtasks_open`.

## Consequences

- The routes keep their behavior and shapes. `TaskSchema` does not list the internal fields `priority` and `pendingAsk`, so parsing drops them and the web must not rely on them.
- The gateway route-contract test validates both routes, their request bodies and their refusals.
