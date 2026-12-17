# ADR 0077: Finish setup response schema

Status: accepted (2026-12-17). MW-386, #956.

## Context

`POST /onboarding/finish` answers `{ state: "active" }`, or refuses with `identity.setup_incomplete` and the list `missing`, but `packages/contracts` had no schema for it (gap B-69 in `docs/web-data-map.md`). `ApiErrorSchema` drops unknown fields on parse, so the generic error branch would lose the list.

## Decision

- Contracts (`packages/contracts/src/identity/api.ts`) add `FinishSetupResponseSchema`.
- Success: `data.state` is the literal `active`.
- Refusal: `ApiErrorSchema` plus `missing`, a non-empty list of `OnboardingStepSchema` values, required when the code is `identity.setup_incomplete` and absent from the other refusals.
- The route behavior is unchanged.

## Consequences

The web can read the missing items with a contract type. Adding the schema to the gateway route-contract test is left to the web screen that calls the route (#667).
