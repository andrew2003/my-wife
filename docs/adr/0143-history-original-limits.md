# ADR 0143: the budget history shows the original limits

Status: accepted (2026-12-23). MW-660 (#1526). Amends ADR 0098.

## Context

ADR 0098 made the history limits the effective weekly limits, so a closed cycle with an over-limit deduction showed less than the budget the user entered (9.850.000 instead of 10.000.000 in the demo seed). The locked design canvas and `docs/web-data-map.md` show the original budget.

## Decision

- In `GET /budget/history/weeks`, `/cycles` and `/export`, `plannedVnd` and `categories[].limitVnd` are the weekly limits before over-limit deductions, including a deduction carried into the first week from the cycle before. A cycle is the sum of its closed weeks. This also applies to the Google Sheets export.
- "Left over" is that limit minus net spending.
- Deductions stay in the over-limit list and in `overLimitVnd` and `penaltyVnd`.
- The enforced weekly limit, the week close and the surplus are unchanged.

## Consequences

Display only: no ledger, stored data or contract schema changes, so the decision is reversible. A week can show spending below its limit and still have an over-limit amount, because the excess is measured against the reduced limit.
