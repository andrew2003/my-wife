# ADR 0025: Four-state fault life cycle in the contracts

Status: accepted (2026-12-15). Implements issue #624 (MW-226) of the spec in `docs/spec/12-rules.md`, "Fault life cycle".

## Context

The spec replaced the separate appeal (with its own window, waiver cards and a vision frame) by one fault life cycle: `pending_reason`, `recorded`, `under_review`, `final`. The reason and the evidence are sent together on the fault card until the fault deadline; nothing changes after `final`. The contracts still described the old model (eight statuses, appeals, waiver cards, `fault.waived`).

## Decision

Changes in `packages/contracts` (ADR 0010 requires this record):

1. `FaultStatusSchema` becomes `pending_reason | recorded | under_review | final`. A new `FaultOutcomeSchema` (`accepted | partly_accepted | kept | waived_system`) says how a `final` fault ended.
2. `FaultEntrySchema` gains `outcome` (null until final) and `faultDeadline`.
3. Events: added `fault.opened`, `fault.under_review`, `fault.final` (with outcome, points and the waiver cause); `fault.recorded` is kept. Removed `fault.waived`, `fault.appeal_decided` and `appeal.opened`.
4. `WaiverCauseSchema` loses `appeal`. `AppealStatusSchema`, `AppealOutcomeSchema`, `SpendWaiverRequestSchema`, `DecideAppealRequestSchema` and `AppealFrameRequestSchema` are removed.
5. Settings: added `fault.min_answer_hours` (default 12, scope rules); removed `appeal.window_hours`. `fault.waivers_per_week` stays (the spec keeps it for a later decision).

Not removed yet: `AppealSchema`, `OpenAppealRequestSchema`, `OpenAppealResponseSchema`, `AppealableSubjectSchema` and the `create_appeal` AI tool. The `ai` service (`/appeal` command) and the web (fault and penalty ledger screens) still import them. They are marked deprecated and are removed together with their callers in the issues that rebuild those parts.

The trial's final window (`trial.final_appeal_hours`, `computeFinalAppealEnd`, trial state `final_appeal`, `trial.ended.finalAppealEndsAt`) is kept on purpose. It is the grace period between the end of the trial and the settlement of the suspended penalties, not a fault appeal, and nothing in `docs/spec` replaces it. Renaming it is a separate contract change.

## Consequences

- `rules` no longer has appeals, the appeal hold on penalty entries, or the frame store; the `/appeals` routes return 404.
- The `schedule` weekly review reads `fault.final` instead of `fault.waived`.
- The `ai` and web callers of the appeal routes fail until their own issues land.
- The web `canAppealFault` helper, the appeal buttons and the old `fault.status.*` locale keys go with the web issue that rebuilds the fault card.
- Follow-ups (filed by the lead): persistence of deferred weeks, the review timeout, and the answer and evidence routes.
- The e2e scenarios `money-extended` and `time-extended` were rewritten for the new life cycle (no appeals; trial settlement makes every suspended penalty due; the fault card, its deadline and `fault.final`). They typecheck but were not run.
