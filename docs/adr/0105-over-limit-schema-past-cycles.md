# ADR 0105: The over-limit list has a schema and reads past cycles

Status: accepted (2026-12-19). #1186, MW-487. Spec: `docs/spec/60-web.md` section 7 (budget), `docs/spec/12-rules.md` section 3. Extends the over-limit list of MW-243.

## Context

`GET /budget/over-limit` returned a service-local `OverLimitItem` with ids only, for the running cycle. The faults and penalties screen needs the category name and short code, the receipts behind an excess and the dates of the weeks, also for earlier cycles.

## Decision

- `packages/contracts/src/budget/api.ts`: `OverLimitItemSchema` and `OverLimitResponseSchema`. Fields added to the old item: `cycleSequence`, `weekFirstDay`, `weekLastDay` (the week of the excess), `deductedFromWeekFirstDay` (the week whose limit was cut, null when none), `categoryName`, `shortCode`, `receiptCount`. Additive for readers of the old fields.
- `budget` reads the running cycle and every cycle in `pastCycles`, newest cycle first and oldest week first within a cycle. Names and short codes come from the categories of that cycle, so an earlier cycle keeps its own.
- `receiptCount` is the number of outgoing transactions booked to the category in that week, with the week taken in the user's time zone.
- A limit adjustment carries no cycle id. An earlier cycle never reads one into week `w` of a category that the running cycle also overspent in week `w - 1`; that deduction is the running cycle's. Category ids are unique per cycle in practice, so this only guards shared ids.
- The week dates are the calendar days of the cycle's first day plus whole weeks. `receiptCount` uses the same week as history and booking (`weekNumberIn`, which follows the closing instant of a closed week), so a time zone change counts nothing twice; the two differ only for receipts within hours of a week boundary after such a change.
- Money rules are unchanged; the local `OverLimitItem` of the service stays for history sums.

## Consequences

The gateway route-contract test validates the response with the schema.
