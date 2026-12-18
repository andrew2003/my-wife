# ADR 0112: Fault points count recorded faults, and deductions carry the category name

Status: accepted (2026-12-19). #1211, MW-494, gaps B-90 and B-92 of `docs/web-data-map.md`. Amends ADR 0100. Spec: `docs/spec/60-web.md` section 7 (budget).

## Context

ADR 0100 counted only `final` faults in `weekCountedPoints`, so the tile "Fault points this week" read 0 on the demo although a fault is recorded with its points at `recorded` (spec 12). The locked canvas counts recorded and final faults and shows 1. Separately, a deduction of a weekly penalty row had `categoryId` only, and category ids are per cycle, so the category of an earlier cycle could not be named.

## Decision

- `weekCountedPoints` sums the faults of the running week that are `recorded`, or `final` and not cancelled. `under_review` and `pending_reason` faults are never counted (they stay in `weekUnderReviewCount` and `counts`). The weekly penalty rule (final faults only) is unchanged.
- `WeeklyPenaltyRow.deductions[]` gains `categoryName`, a string or null. `rules` fills it from `budget` (`GET /budget/overview`, then `GET /budget/history/cycles` and `GET /budget/cycles/:id`, all existing). It is null when budget does not know the id or cannot be read; the penalties list still answers.

## Consequences

`categoryName` is a required (nullable) field, so a consumer that builds a row by hand must add it. The demo seed of #1208 should read 1 for the tile; the seed ids of the cycle a week belongs to are a dev-runner concern outside this change.
