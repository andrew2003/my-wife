# ADR 0060: display type of a timetable row

Status: accepted (2026-12-16). Implements issue #854 and the owner's answer to Q-0023, part 1 (`docs/decisions.md`; `docs/spec/60-web.md`, section 6).

## Context

The timetable sheet canvas draws four block types: work, study, routine and rest. A row only stored its kind (`task` or `routine_block`), which decides check-ins and faults.

## Decision

- `packages/contracts` adds `TimetableDisplayTypeSchema` (`work`, `study`, `routine`, `rest`) as a separate field, `displayType`. The kind stays in `type`, unchanged.
- `TimetableRowSchema` and `DayBlockSchema` require `displayType`, so every read returns it.
- `SaveTimetableRowRequestSchema` takes it as optional. A new row without one derives it from the kind: `task` gives `work`, `routine_block` gives `routine`. An edit without one keeps the stored value, unless the kind changes, which derives it again.
- An unknown value is refused with the problem `{ code: "required", field: "displayType" }`, like an unknown kind.
- The two fields are independent: any display type is allowed with either kind.

## Consequences

- Fault rules, check-ins, block states and action items read `type` only. The display type never changes a penalty.
- A display type loosens nothing, so it applies at once, also while a loosening is pending.
- Clients that do not send `displayType` keep working.
