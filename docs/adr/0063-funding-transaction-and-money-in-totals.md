# 0063. Cycle funding in the budget overview and money-in totals

- Status: accepted
- Date: 2026-12-17
- Issue: #883 (MW-341), gap B-56 in the web data map
- Amends: ADR 0061

## Context

The transactions tab lists cycle funding and shows money in for the day, week and cycle. A
funding receipt was kept only in the `fundings` list of `budget`, without a time or a code, so
`GET /budget/overview` never showed it, and there was no money-in total.

## Decision

- `TransactionSchema` gets an optional `fundingCode`, set on `cycle_funding` rows only: the code
  `budget` issued and the receipt matched. `memo` stays the text of the email, which is untrusted.
- `BudgetOverviewResponse` gets required `todayInVnd`, `weekInVnd` and `cycleInVnd`.
- A confirmed funding receipt keeps its booked time, memo, code and cycle. The overview lists it
  in `transactions[]` as `direction` `in`, `transactionType` `cycle_funding`,
  `reconciliationResult` `matched`, on the funded account, with no category. It stays in
  `fundings`; it is not copied into the booked transactions, so no category, overspend or surplus
  figure can see it.
- A receipt recorded as funding is not processed further as a transfer, refund or bank event.

Money-in rules:

- Incoming rows of the current cycle count, except `refund` (already netted in the spent totals)
  and `internal_transfer` (the user's own money moving between accounts).
- Today is the calendar day in `calendar.time_zone`; the week is the row's `weekIndex`, so the
  total agrees with the rows of the week. A funding booked before the first day is in week 1.

## Consequences

- Consumers of the overview see incoming funding rows and must keep filtering by direction before
  they call a row spending.
- The weekly balance check still reads booked transactions only, as before.
