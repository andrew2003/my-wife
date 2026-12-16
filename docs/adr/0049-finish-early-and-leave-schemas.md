# ADR 0049: finish-early and leave request and response schemas

Status: accepted (2026-12-16). Implements issue #806 (gap B-44 in `docs/web-data-map.md`).

## Context

`POST /tasks/:id/finish-early` and `POST /tasks/:id/leave` returned service-local shapes. The web could not type the running-block card actions (MW-271) with contract types, and no route-contract test validated the responses.

## Decision

Add `packages/contracts/src/schedule/block-actions.ts`, exported from the schedule index:

- `SessionViewSchema`: the session as the service returns it (stored fields plus `plannedEndAt`, `remainingSeconds`, `phase`, `monitoringPaused`, `break`, `serverNow`).
- `FinishEarlyResponseSchema`: `{ ok, data: { task, session | null } }`. The route has no body.
- `LeaveRequestSchema`: `{ reason }`, trimmed and non-empty. `LeaveRecordSchema` and `LeaveResponseSchema`: `{ ok, data: { leave, task } }`.
- Refusal codes as constants: `FINISH_EARLY_ERROR_CODES` (`schedule.finish_early_invalid_state`, `schedule.finish_early_subtasks_open`), `LEAVE_ERROR_CODES` (`schedule.leave_already_started`, `schedule.leave_limit_reached`). The limit refusal carries `details.limit` (`LeaveLimitDetailsSchema`), the user's `schedule.leave_per_week`, so the web can fill its message. Other errors (401, 404 `schedule.task_not_in_plan`, 400 `schedule.invalid_request`) follow the common error shape.

The `:id` of both routes is the occurrence id returned by `GET /timetable-rows/day/:date` (ADR 0046). The service validates the leave body with `LeaveRequestSchema`.

## Consequences

- Additive; no route behavior changes. The gateway already forwards `/tasks`.
- Per Q-S (decisions of 2026-12-16) neither action has an undo route.
