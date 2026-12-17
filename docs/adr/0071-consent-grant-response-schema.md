# ADR 0071: Consent grant response schema

Status: accepted (2026-12-17). MW-366, #923.

## Context

`POST /consents` answers `{ consent }`, but `packages/contracts` had no schema for it, so the web could not use a contract type and the route-contract test could not validate the answer (part of G-C1 in `docs/web-data-map.md`).

## Decision

- Contracts (`packages/contracts/src/identity/api.ts`) add `ConsentGrantResponseSchema`: `okOrError` around `{ consent: ConsentRecordSchema }`.
- Refusals, including 409 `identity.consent_text_outdated`, use its error branch (`ApiErrorSchema`).
- The request schema, the route behavior and the consent wording are unchanged.

## Consequences

The gateway route-contract test validates the success answer and the 409 refusal of `POST /api/consents`.
