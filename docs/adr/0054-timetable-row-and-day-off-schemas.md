# ADR 0054: timetable row and day-off schemas

Status: accepted (2026-12-16). Implements issue #835 (gap B-50 in `docs/web-data-map.md`; `docs/spec/20-schedule.md`, section 1a).

## Context

The timetable sheet routes of `schedule` had no schema in `packages/contracts`, so the web would have had to redeclare them. `DayBlockSchema.pendingChange` was `z.null()` although the service returns the pending change object, so `GET /timetable-rows/day/:date` and `/days` failed their own schema for a row with a pending lowering. `DELETE /days-off/:date` accepted a past date.

## Decision

- `packages/contracts/src/schedule/timetable.ts` adds the row, the pending change, the save request, the responses of the row and day-off routes, and the day-off request and path.
- The 422 `schedule.row_invalid` carries `details` as a list of problems: `required` or `end_before_start` with a `field`, or `overlap` with `field`, `day` and `otherRowId`. The common `ApiErrorSchema` describes `details` as an object, so `SaveTimetableRowResponseSchema` has its own branch for this error. The common schema is unchanged.
- `POST /timetable-rows/:id/open` and `.../cancel-pending` take no body, so they have no request schema.
- `DayBlockSchema.pendingChange` becomes the pending change or null.
- `DELETE /days-off/:date` refuses a past date with 422 `schedule.day_off_past`, and a malformed date with 400 `schedule.invalid_request`.

## Consequences

- The routes keep their shapes; the only behavior change is the refusal in `DELETE /days-off/:date`.
- The gateway route-contract test validates these routes, their request bodies and their refusals.
