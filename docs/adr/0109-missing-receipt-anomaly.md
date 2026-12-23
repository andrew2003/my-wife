# ADR 0109: A balance mismatch opens a missing receipt anomaly

Status: accepted (2026-12-19). #1190, MW-491, gap B-87, decision Q-AW (answer A). Spec: `docs/spec/60-web.md` section 7 (budget), `docs/spec/10-budget.md` section 9.

## Context

The weekly balance check published `balance.discrepancy_found` and nothing else, so a gap never reached `anomalies[]`, and no route let the user say where the money went.

## Decision

- `packages/contracts/src/budget/api.ts`: `MissingReceiptSchema` (`bankAccountId`, `gapVnd`, `takenAt`, `suggestedCategoryId`) and the optional `AnomalyViewSchema.missingReceipt`, set on `missing_receipt` rows only. `AnswerBalanceGapRequestSchema` (`{target: "category", categoryId}` or `{target: "bank_fee"}`) and `AnswerBalanceGapResponseSchema` (`anomalyId`, `categoryId`, `transactionId`, `amountVnd`) for the new route `POST /budget/anomalies/:id/balance-gap`. Additive; the gateway already forwards `/budget`.
- A check above `budget.balance_tolerance_vnd` whose balance is lower than the ledger opens one row per account and period (`id` is the id of `balance.discrepancy_found`, `subjectRef` `account:<id>`). `gapVnd` is the integer VND difference and follows later rechecks; a gap that a late mail explains closes with `anomaly.resolved`. A balance higher than the ledger is money in and opens no row.
- One category is suggested, by code: the variable category of that account with the most spending booked in the cycle, else the first one, else any variable category, never the bank fees category; null when there is none.
- The answer books an outflow of exactly `gapVnd`, taken from the gap budget holds and never from the request, dated at the balance time, with the synthetic reference `balance-gap:<id>:<gapVnd>`. `bank_fee` books it to the system category `BF` (created when missing, as for a fee mail) as `bank_fee`; a category must be a variable category of the cycle (`400 budget.category_not_offered`). The cycle must be running (`409 budget.cycle_not_running`). The anomaly closes with `anomaly.resolved`; an answered or unknown id is `404 budget.anomaly_not_found`. The ledger audit record comes from the usual booking.
- No `anomaly.opened` event is published for this kind: it is for the inbox and the overview already lists the row.
- Snapshots, gaps and the report state of the balance check are stored in the `budget` schema (`balance_snapshot`, append-only, and `balance_period`), so an open gap survives a restart and an answered one stays closed (#1550). Without a database (dev runner, tests) they live in memory.

## Consequences

The gateway route-contract test validates the new route and the overview row. Nothing moves money: the bot only records what the user says the gap was.
