# ADR 0153: `schedule` can take a wake fault back

Status: accepted (2026-12-24). #1644.

## Context

`schedule` raises `routine.late_detected` when the grace passed with no accepted photo. When `notify` could not tell `schedule` about a photo, it reports the photo later with its send time. The fault may be open by then although the photo was in time and was lost on our side. No event could take it back.

## Decision

- New event `routine.late_withdrawn`, published by `schedule`, with `routine`, `faultType`, `occurredAt` and `minutesLate` of the report it takes back. `rules` identifies the fault from them as it does for `routine.late_detected`.
- `schedule` publishes it when a report shows an in-time photo that our side lost, or when an in-time photo that it hears of after the report passes.
- The penalty rule does not change: a failure on our side never makes a morning late.

- `rules` keeps the event in its events stream and reads it on the durable of `routine.late_detected` (`rules-routine`). It finds the fault by the same signal and makes an open one `final` and `waived_system` with the existing cause `misread` and the system cause `late_withdrawn:<event id>`. No contract or penalty rule changes.
- A withdrawal that arrives before its report opens the fault already waived; the report is then a duplicate. Such a fault carries the default weight.
- A fault that is `final` already is not changed (spec 12 section 2). If it counted, `rules` writes the audit record `fault.withdrawal_too_late`.
- `routine_missed` is refused: that fault is named by the id of its report, which a withdrawal does not carry.

## Consequences

- An open fault was never counted: the week's penalty, the reward and the point balance are computed from `final` faults only, so nothing has to be reversed.
- `rules` does not settle a fault while the routine consumer is behind.
- A wake fault that reached `final` before the withdrawal stays. Reversing it would need a change to spec 12 (nothing changes after `final`; a week is computed once) and is not decided.
- `schedule` never withdraws on a lost-photo report once the challenge is graded.
- The durable `rules-routine` now reads two subjects and is updated in place. An older `rules` cannot start against it: a rollback has to delete that consumer first.
