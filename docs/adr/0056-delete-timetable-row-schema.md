# ADR 0056: delete a timetable row

Status: accepted (2026-12-16). Implements issue #836 (`docs/spec/60-web.md`, section 6; `docs/spec/20-schedule.md`, section 1a).

## Context

The timetable sheet needs to delete a row. Removing a monitored block loosens monitoring, so it applies from the next week start and can be cancelled. The delete route had no response schema, and `PendingChangeSchema` could not tell a removal from turning monitoring off.

## Decision

- `DeleteTimetableRowResponseSchema` answers `{ row }`: null when the row is gone at once, else the row with its pending removal.
- `PendingChangeSchema` gets an optional `removal: true`. A pending removal keeps the row's times and weekdays and has `monitored: false`.
- `POST /timetable-rows/:id/cancel-pending` cancels a pending removal as it does a lowering.

## Consequences

- The addition is optional, so existing payloads stay valid. A consumer that shows pending changes must check `removal` to label it correctly.
