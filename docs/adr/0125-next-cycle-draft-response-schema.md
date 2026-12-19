# ADR 0125: Response schema of the next cycle draft

Status: accepted (2026-12-19). #1325, MW-541 (backend gaps B-119 to B-121).

## Context

The budget sheet calls `POST /budget/cycles/next-draft`, and contracts had no schema for its answer, so the route-contract test could not check it. `GET /budget/plan/checks` answered `{ canSign, problems }` while `PlanChecksResponseSchema` (ADR 0103) declares `{ ok, problems }`.

## Decision

- Add `NextCycleDraftResponseSchema`: `okOrError({ cycle: BudgetCycleSchema })`. It describes what `budget` already answers.
- The plan checks schema is unchanged. `budget` now answers `ok` instead of `canSign`, as the schema says. The web reads only `problems`.
- `GET /budget/plan/checks` takes `cycle=current|next` like the budget sheet routes (default `current`; any other value is 400; `404 budget.no_next_draft` when no draft exists). The response shape is the same.
