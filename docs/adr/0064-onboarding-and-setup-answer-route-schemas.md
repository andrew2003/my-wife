# 0064. Onboarding, setup answer and language route schemas

- Status: accepted
- Date: 2026-12-17
- Issue: #894 (MW-347)

## Context

The first-time setup screen (spec 60 section 4) calls four identity routes whose payloads had no
schema in `packages/contracts`, or only a request schema, so the route-contract test (ADR 0041)
could check only that the routes exist.

## Decision

The schemas describe what identity already does; no behaviour changes.

| Route                            | Request                                   | Response                               |
| -------------------------------- | ----------------------------------------- | -------------------------------------- |
| `PUT /profile/locale`            | `UpdateLocaleRequestSchema`               | `UpdateLocaleResponseSchema`           |
| `GET /onboarding/progress`       | none                                      | `SetupProgressResponseSchema`          |
| `POST /onboarding/steps`         | `CompleteOnboardingStepRequestSchema`     | `CompleteOnboardingStepResponseSchema` |
| `POST /onboarding/setup-answers` | `SetupAnswersRequestSchema`               | `SetupAnswersResponseSchema`           |

A setup answer is a non-empty record from a registry setting key to a value. The contract does not
list which keys setup accepts and does not type the values: identity holds that list and validates
each value against the registry. Adding a setup question therefore needs a registry key when it is
new, but no change to the request schema (#895).

## Consequences

- A request with a registry key that setup does not accept passes the schema and is refused by
  identity with `identity.invalid_setting`.
- The `setup` field of the sign-in session is not covered: the web does not read it through one of
  these routes.
- The route-contract test checks the four routes against these schemas with stub upstream data.
