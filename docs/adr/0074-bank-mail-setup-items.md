# ADR 0074: Receipt-email commitment and forwarding confirmation are setup items

Status: accepted (2026-12-17). MW-384, #954.

## Context

Step 4 of first-time setup (spec 40 section 7) asks the user to commit that bank receipts arrive at the sign-in Gmail address and to set up Gmail forwarding. `OnboardingStepSchema` had no value to record either. Nothing can observe the Gmail filter before mail arrives (decision for Q-AP), so both are self-declared, like `time_zone` (ADR 0070).

## Decision

- `OnboardingStepSchema` gains `receipt_email_commitment` and `forwarding_confirmation`. They appear in `GET /onboarding/progress` (`items`, `resumeStep`, `missing`), before `mail_forwarding`, as required items, and in `onboarding.step_completed`.
- `identity` records each with `POST /onboarding/steps`. Neither can be skipped (`identity.step_required`).
- Neither is a consent record. The consent question of setup is still open.

## Consequences

- No new route and no database migration: each item is a row of `identity.onboarding_steps`.
- Consumers of `onboarding.step_completed` receive two new values; `budget` and `schedule` act only on `qa_templates`.
- An account that is already `active` is not asked.
- An `onboarding` account cannot finish until both are recorded. The web counts them in step 4; the controls that record them come with that screen (#667).
