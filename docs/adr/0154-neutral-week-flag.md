# ADR 0154: A week summary says whether the week is neutral

Status: accepted (2026-12-24). MW-644, #1497.

## Context

A week that overlaps a sick, travel or holiday period is neutral in the budget history: it is not counted in `cleanWeeks` (#1648). The by-week view reads `WeekSummary`, which has only `faultPoints`. Waived faults leave no points, so the view labels such a week as clean.

## Decision

- `WeekSummary` gets the optional boolean `neutral`. `budget` always sends it, on `GET /budget/history/weeks` and on the weeks of `GET /budget/history/export`.
- `neutral: true` means the real window of the week overlaps a special-mode period, by the same rule as `cleanWeeks`. It does not depend on fault points, and the week may also have them.
- The field is optional in the schema, so a reader or a fixture without it stays valid. A missing value reads as not neutral.

## Consequences

- A view that labels weeks has to check `neutral` before it calls a week with no fault points clean.
- No money figure, fault point, penalty or cycle summary changes. The value is derived when the history is read, so a retroactive period also marks weeks already closed.
