# ADR 0100: Contract of the fault summary and the fault list filters

Status: accepted (2026-12-18). #1180, MW-481, gap B-14, tile figures of MW-278 (#676).

## Context

`GET /faults` is paged (50 per page), so the web cannot count faults per state, and nothing gives the running week's counted points. The faults and penalties tab shows filter chips with counts, "Fault points this week" and "faults under review, not counted for now". Points are decided by code; the web must not add them.

## Decision

- `packages/contracts/src/rules/api.ts` gains `FaultSummarySchema`, `FaultSummaryResponseSchema` and `ListFaultsQuerySchema`.
- `GET /faults/summary` (gateway `GET /api/faults/summary`, owned by `rules`) returns: `counts` (one figure per `FaultStatusSchema` value over every fault of the user), `total`, `weekFirstDay`, `weekCountedPoints`, `weekUnderReviewCount`, `tierReached` (the highest `fault.thresholds` entry whose points are reached, or null), `scaleMax` (the points of the highest threshold), `cleanWeekStreak` and `reasonQuotaLeft` (per fault type).
- The running week is the user's local week (`calendar.time_zone`, `calendar.week_start_day`); UTC Monday weeks when the calendar cannot be read. Time comes from the service clock parameter.
- Amended by ADR 0112: `weekCountedPoints` also counts `recorded` faults. Original text: `weekCountedPoints` sums only faults of the running week that are `final` and not cancelled (the same rule as the weekly penalty). An `under_review` fault is counted in `weekUnderReviewCount` and in `counts.under_review`, never in the points.
- `cleanWeekStreak` is the `cleanWeeks` of the stored reward result of the directly preceding week, 0 when that week is missing or not clean. It is whole weeks; the day display is a web concern (Q-0034 AX).
- `reasonQuotaLeft[type]` is `reason.quota_per_week` minus the honest reasons of that type in the 7 days up to now, the same window the scoring uses, never below 0.
- `GET /faults` accepts `status` (a fault status) and `week` (the first local day, `YYYY-MM-DD`). A malformed value answers 400 `invalid_status` or `invalid_week`. Filtered lists keep the keyset paging and the newest-first order.

## Consequences

Additive only. The gateway already forwards `/faults` and its query string to `rules`; the route-contract test now validates the summary body and the filtered list.
