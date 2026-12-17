# ADR 0080: Categories and cycle amount per account on the budget sheet

Status: accepted (2026-12-17). #957.

## Context

The budget sheet shows each bank account with the categories it manages and its amount per cycle (`docs/spec/60-web.md` section 7). The accounts tab of `GET /budget/sheet` carried neither (gap B-05 in `docs/web-data-map.md`), and the route had no contract schema. A list does not fit in a sheet cell, which holds one scalar value.

## Decision

- Each row of the accounts tab gains two fields beside `cells`: `categories`, a list of `{ id, name }`, and `cycleAmountVnd`, the integer VND sum of the cycle limits of those categories. An account without a category has an empty list and 0.
- Both come from the categories of the cycle the sheet shows. The next cycle draft is not counted, and neither is a category that waits for an account.
- The amount is the plan: weekly overspend deductions and spending do not change it.
- `packages/contracts/src/budget/api.ts` adds `BudgetSheetAccountRowSchema` and `BudgetSheetAccountsResponseSchema`. The response schema covers the accounts tab, whether it was asked for alone or with the other tabs; the other tabs stay without a schema.

## Consequences

Additive change: the cells and the other tabs are unchanged.
