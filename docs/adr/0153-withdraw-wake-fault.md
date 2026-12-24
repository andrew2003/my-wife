# ADR 0153: `schedule` can take a wake fault back

Status: accepted (2026-12-24). #1644.

## Context

`schedule` raises `routine.late_detected` when the grace passed with no accepted photo. When `notify` could not tell `schedule` about a photo, it reports the photo later with its send time. The fault may be open by then although the photo was in time and was lost on our side. No event could take it back.

## Decision

- New event `routine.late_withdrawn`, published by `schedule`, with `routine`, `faultType`, `occurredAt` and `minutesLate` of the report it takes back. `rules` identifies the fault from them as it does for `routine.late_detected`.
- `schedule` publishes it when a report shows an in-time photo that our side lost, or when an in-time photo that it hears of after the report passes.
- The penalty rule does not change: a failure on our side never makes a morning late.

## Consequences

- `rules` has to consume the event and close the fault as `waived_system`, including a penalty that already counted it. Until it does, the fault stays.
