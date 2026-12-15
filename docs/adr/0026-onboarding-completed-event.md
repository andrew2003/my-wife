# ADR 0026: The onboarding.completed event

Status: accepted (2026-12-15). Implements issue #616 of the spec in `docs/spec/40-identity-onboarding.md`, section 7 and section 8.

## Context

The spec lists `onboarding.completed` among the events `identity` publishes, and an account becomes `active` when every required setup item is complete and the commitment is signed. The contracts had `onboarding.step_completed` but not `onboarding.completed`.

## Decision

`packages/contracts` (ADR 0010 requires this record): the identity events gain `onboarding.completed` with an empty payload. It is published once, when the account moves from `onboarding` to `active`.

## Consequences

- `identity` publishes the event before it saves the `active` state, so a failed publish leaves the account in `onboarding` and a retry of `POST /onboarding/finish` succeeds.
- Consumers that need the moment setup ended can subscribe to it; `user.activated` is still published right after.
