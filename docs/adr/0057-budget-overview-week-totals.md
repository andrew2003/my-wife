# 0057. Cycle total and week totals in the budget overview

- Status: accepted
- Date: 2026-12-16
- Issue: #849 (MW-325), gap B-09 in the web data map

## Context

The budget cycle card of the home screen shows the cycle total, the weekly limit and a bar of
this week's spending over that limit (Q-0021, Q-K B). `GET /budget/overview` has only
per-category figures, and the web may not compute money.

## Decision

`BudgetOverviewResponse` gets three required fields, integer VND, computed by `budget`:

- `cycleTotalVnd`: the total of the cycle plan; without a stored plan, the sum of the category
  cycle amounts.
- `weekLimitVnd`: the plan's limit of the current week (even or manual split), minus the
  overspend deductions applied to the category limits of that week, never below 0.
- `weekSpentVnd`: outgoing transactions of the cycle's categories in the current week, net of
  refunds, as in the week close. Money in, internal transfers and spending that has no category
  yet are not counted.

## Consequences

- The change only adds fields; readers that ignore unknown fields are unaffected.
- The route-contract test validates the overview response.
- The category rows of the same response still show outgoing spending without refunds, so after
  a refund their sum is higher than `weekSpentVnd`.
