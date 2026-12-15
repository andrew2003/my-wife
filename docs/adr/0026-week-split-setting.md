# ADR 0026: The `budget.week_split` setting

Status: accepted (2026-12-15). Implements issue #636 of the spec in `docs/spec/10-budget.md`, section 2.

## Context

The owner removed per-week amounts per category: the user enters one amount per category for the whole cycle and a cycle total, and the total is split over the weeks either evenly or by hand. `docs/spec/02-defaults.md` already lists `budget.week_split` (`even` by default, or `manual`), but the settings registry in `packages/contracts` had no such key, so `budget` had nothing to read.

## Decision

1. Add `budget.week_split` to the settings registry: `z.enum(["even", "manual"])`, default `even`, scope user, owner `budget`.
2. No other contract changes. The cycle plan (`total_vnd`, `week_split`, `week_limits_vnd[]`) is stored inside `budget` for now; exposing it through an API or event schema is a later issue.
3. The old rule is replaced inside `budget`: weekly limits were only ever the even split of each category's cycle amount. They are now derived from the cycle plan (`cycle_limit * week_limit / cycle_total`, rounded down to `budget.weekly_limit_rounding_vnd`, remainder in the last week). With an even split the result equals the former rule, so existing tests keep their values.

## Consequences

- A manual split is capped by what is left of the cycle total and the weeks must sum to the total.
- The web screen for entering week limits by hand is a separate issue.
