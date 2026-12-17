# ADR 0070: Time zone is a first-time setup item

Status: accepted (2026-12-17). MW-362, #919.

## Context

Spec 40 section 7 makes the time zone a required item that the user confirms. `calendar.time_zone` has a default, so its value cannot show whether the user confirmed it, and `OnboardingStepSchema` had no value to record that.

## Decision

- `OnboardingStepSchema` gains `time_zone`. It appears in `GET /onboarding/progress` (`items`, `resumeStep`, `missing`) as a required item and in `onboarding.step_completed`.
- `identity` records it when the user saves `calendar.time_zone` with `PUT /settings` while the account is `onboarding`; `POST /onboarding/steps` with `time_zone` records it too. It cannot be skipped.

## Consequences

- No new route and no database migration: the step is a row of `identity.onboarding_steps`.
- Consumers of `onboarding.step_completed` receive a new value; `budget` and `schedule` act only on `qa_templates`.
- The web step 3 must count `time_zone` among its items.
