# ADR 0108: Weekly penalties list

Status: accepted (2026-12-19). #1185, MW-486, gap B-82 of `docs/web-data-map.md`. Spec: `docs/spec/60-web.md` section 7 (budget) and `docs/spec/12-rules.md` section 3.

## Context

The penalties tab lists one row per closed week and shows the paid total on the "Penalty savings fund" tile. `GET /weekly-penalties` is internal (for the history in `budget`) and carries neither the tier, the waived count, the deducted category, the transfer code, the due date, the paid date nor the matched receipt. `GET /penalties` has no week and no paid total.

## Decision

Additive only.

- `rules/api.ts`: `WeeklyPenaltyStatusSchema`, `WeeklyPenaltyRowSchema`, `WeeklyPenaltiesSchema` and `WeeklyPenaltiesResponseSchema`.
- `GET /penalties/weeks` in `rules` (the gateway already forwards the `/penalties` prefix) returns `weeks` and `paidTotalVnd`.
- One row per stored weekly result, newest week first (as the spec draws it), including weeks with no penalty (`status` `none`, amount 0, no ledger entry).
- `tierPoints` is the points of the highest tier the week reached, from the tiers stored with the week, so a settings change never rewrites it; null below the first tier.
- `waivedCount` is the number of final faults of the week that do not count toward it.
- `deductions` are the `want` categories the penalty was taken from, read from the penalty debt allocation; empty when none.
- `paidAt` is the time of the `penalty.paid` audit record and `matchedReceiptId` the receipt that paid the entry; both null until paid.
- `paidTotalVnd` is the sum of every paid penalty of the user, whatever its source. Integer VND, computed in code.
- The rows are built by a pure function (`weekly-penalty-rows.ts`); the route only reads the stores.

## Consequences

No breaking change, no migration. The week of a fault comes from its stored `weekFirstDay` (ADR 0101), so faults recorded before that field existed are not counted as waived.
