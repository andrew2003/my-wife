# 0061. Cycle and today figures and unknown-spend details in the budget overview

- Status: accepted
- Date: 2026-12-16
- Issue: #860, gaps B-09 and B-20 in the web data map
- Amends: ADR 0057 (`weekSpentVnd`)

## Context

The budget overview shows spent and left for the cycle and for each category, the amount spent
today, and each open unknown expense with a button per category. `GET /budget/overview` had only
week figures, an anomaly carried no amount, time or memo, and the web may not compute money. The
artboard counts an unknown expense in the totals before the user has given it a category.

## Decision

`BudgetOverviewResponse` gets new fields, integer VND, computed by `budget`:

- Required `cycleSpentVnd`, `cycleRemainingVnd` (`cycleTotalVnd` minus spent, may be negative) and
  `todaySpentVnd`.
- Each category row (`OverviewCategorySchema`) adds `cycleSpentVnd` and `cycleRemainingVnd`
  (the category's cycle amount minus spent, may be negative).
- An anomaly adds an optional `expense` with `amountVnd`, `occurredAt`, `memo` and
  `offeredCategoryIds`: the categories a reply is accepted for, which are the `variable` ones.
  `budget` sends it for every unknown expense; it is optional because other anomaly kinds of the
  contract have no expense.

Rules for the figures:

- Every figure is net of refunds with the one rule of the week close, applied per category to the
  refunds inside the window and never below 0. A refund today of an earlier expense therefore
  cannot lower what was spent today in another category.
- An open unknown expense of the current cycle counts in the cycle, week and today totals
  (`cycleSpentVnd`, `weekSpentVnd`, `todaySpentVnd`, and so in `cycleRemainingVnd`), and in no
  category row. It stops counting separately once a transaction with its bank reference is booked.
- Likewise an outgoing `foreign_card` transaction of the current cycle with no category counts in
  those totals and in no category row (decided 2026-12-17, #873).
- "Today" is the calendar day of the request time in `calendar.time_zone`. Weeks stay UTC days,
  as `schedule` defines the week boundary, so early on a local Monday an expense can be in today's
  total while the week is still the previous one.

## Consequences

- `weekSpentVnd` is now the sum of the category rows plus the open unknown expenses of the week,
  which also changes the week bar of the home screen.
- The overspend check at week close is unchanged: it works on booked category spending only.
- `memo` is text from an email: untrusted data, shown as is.
