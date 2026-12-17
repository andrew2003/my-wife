# ADR 0072: Debt close routes and debt response schema

Status: accepted (2026-12-17). MW-375, #940.

## Context

A debt could be opened but not closed by hand (gap B-24), and `POST /budget/debts` had no response schema, so the debts tab (#677) and the route-contract test had no contract type.

## Decision

- Contracts (`packages/contracts/src/budget/api.ts`) add `DebtResponseSchema`: `okOrError(DebtSchema)`. It answers `POST /budget/debts`, `POST /budget/debts/:id/write-off` and `POST /budget/debts/:id/paid`. The add route keeps the body it already sent.
- The two new routes take no body. Refusals use the error branch (`ApiErrorSchema`): `budget.debt_not_found` (404), `budget.debt_closed`, `budget.debt_wrong_kind`, `budget.debt_no_category` and `budget.cycle_not_running` (409).
- Only a receivable can be written off and only a payable marked as paid, as the locked design canvas draws them.
- No new event. Marking a payable as paid publishes nothing, because no consumer needs it.

## Consequences

The gateway route-contract test validates the three routes. `DebtSchema.dueAt` was already nullable; a debt added without a date now returns `null`.
