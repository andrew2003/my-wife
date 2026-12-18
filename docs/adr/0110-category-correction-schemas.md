# ADR 0110: The category correction has schemas and returns the recomputed excess

Status: accepted (2026-12-19). #1191, MW-492, gap B-88. Spec: `docs/spec/60-web.md` section 7 (budget), `docs/spec/12-rules.md` section 3. Builds on ADR 0105.

## Context

`POST /budget/transactions/:id/category` had no schema and answered `{ result }` only. The budget screen edits a category through the drawn rows and the excess shows on the faults and penalties tab (Q-0032, answer A), so the web needs the recomputed excess of a closed week in the same response.

## Decision

- `packages/contracts/src/budget/api.ts`: `CategoryCorrectionRequestSchema` (`categoryId`), `CategoryCorrectionWeekSchema` and `CategoryCorrectionResponseSchema`. New exports only; nothing existing changes.
- The response keeps `result` (`reclassified` or `unchanged`) and adds `week`: null while the week of the transaction is open, otherwise the cycle id, the week index, the total `excessVnd` of that week after the recomputation and its over-limit rows (`OverLimitItemSchema`, ADR 0105). A repeat answers `unchanged` with the same week.
- The rows come from the same read as `GET /budget/over-limit`, so the list reflects the correction by construction.
- Money rules are unchanged: the recomputation, audit records and notices stay in the reclassifier.

## Consequences

The gateway route-contract test validates the response with the schema; the request schema is used by the service to validate the body.
