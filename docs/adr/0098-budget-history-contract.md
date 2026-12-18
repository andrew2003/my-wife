# ADR 0098: Contract and facts of the budget history

Status: accepted (2026-12-18). #1163, MW-280 (#678), gaps B-25 and the history part of B-36, decision L-10.

## Context

`GET /budget/history/weeks`, `/cycles` and `/budget/history/export` exist (#640) but have no schema in `packages/contracts`, so the route-contract test cannot check them. The History tab of the budget screen also needs values the summaries lack: the last day of a cycle, trial mode, clean weeks, the cycle sequence of a week, fault points and the fault penalty of a week, and per-category limits and spending for "View details". Fault points and penalties are facts of `rules`, not of `budget`.

## Decision

- `packages/contracts/src/budget/api.ts` gains `HistoryCategorySchema`, `WeekSummarySchema`, `CycleSummarySchema`, `BudgetHistoryWeeksResponseSchema`, `BudgetHistoryCyclesResponseSchema` and `BudgetHistoryExportResponseSchema`. The two list responses are paged (`items`, `page`, `pageSize`, `total`); the export response is `{ weeks, cycles }` without paging.
- A week summary adds `cycleSequence`, `faultPoints`, `faultPenaltyVnd` and `categories`. A cycle summary adds `lastDay`, `trial`, `cleanWeeks`, `faultPoints`, `faultPenaltyVnd` and `categories`. Each category entry has `categoryId`, `name`, `priority`, `limitVnd` and `spentVnd`, in plan order: the limit is the sum of the effective weekly limits of the closed weeks (the week limit for a week), the spending is net of refunds.
- L-10: the "Penalties" figure is `faultPenaltyVnd`, the fault-tier penalty issued by `rules` for the week (summed for a cycle). `penaltyVnd` keeps its meaning, the over-limit deduction, and is never added to it.
- `GET /budget/history/export` also lists, for each week and cycle, `transactions` (`id`, `occurredAt`, `amountVnd`, `direction`, `memo`, `categoryId`): the transactions booked to the period's categories in its closed weeks. The paged routes do not carry them. This feeds the "transactions" tab of the period export (ADR 0097).
- `GET /budget/overview` lists the transactions without the rows of cycles that a later cycle replaced (`pastCycles`); those belong to the history. A late row of the cycle just before stays listed.
- `budget` reads the facts from `rules` through a new internal route `GET /weekly-penalties` (header `x-user-id`), which lists the stored weekly results: `weekId`, `firstDay`, `points`, `issuedVnd`. A week is matched by its first day. A week with no stored result has 0 points and is clean. When `rules` cannot be read the history routes answer 502 `source_unavailable`; they never show a zero for an unknown value.
- A cycle ran in trial mode when its first day is before the first day of the earliest cycle plus `trial.weeks` weeks (user setting, default 4). Turning the trial off early is not read here.
- The cycle list holds closed cycles only (spec 10 section 2: each closed cycle keeps a summary). The running cycle appears in the week list for its closed weeks but is no cycle row until it closes; before, it was listed with a partial sum.
- The demo seed holds three past cycles and the closed weeks the artboard draws; the penalties and fault points of the seeded weeks are written to the `rules` store of the dev runner.

## Consequences

Additive only: existing fields keep their meaning, so the `sync` export keeps working and may list the new fields later. The web reads the History tab from one service and never joins `budget` and `rules`.
