# ADR 0099: Contract of the full budget sheet and its writes

Status: accepted (2026-12-18). #1170, MW-475, gaps B-26, B-27, B-77 (the schema of the full sheet response: cycle section, category rows, fixed-costs note) and B-79.

## Context

`GET /budget/sheet` has a schema only for the accounts tab (ADR 0080). The cycle section, the categories tab, the writes that change the cycle and the categories, and the plan checks have none, so the route-contract test cannot check them (docs/web-data-map.md, section Budget sheet).

## Decision

- New file `packages/contracts/src/budget/sheet.ts`, additive only.
- `BudgetSheetResponseSchema`: `cycle` (`id`, `state`, `firstDay`, `lastDay`, `weeks`, `weekIndex` or null, `totalVnd`, `weekSplit` `even|manual`, `weekLimitsVnd`), `readOnly`, `fixedCostsNote` (string or null) and `tabs.categories[]`. A row has `entityId` and cells `name`, `shortCode`, `priority`, `kind`, `cycleLimitVnd`, `bankAccountId`, `account` (name), each with `editable`.
- Cycle writes (B-26) use `CycleWriteRequestSchema`, discriminated by `field`: `totalVnd`, `weekSplit`, `weekLimitVnd` (with `weekIndex`), `moveRest`. Category writes (B-27) use `CategoryWriteRequestSchema`, discriminated by `action`: `set`, `add`, `delete`, `spreadRemaining`.
- Both responses carry `stored`, `capped` and `requested`, so the gold note can say what was kept and why. The web never computes a cap or a split; the service does.
- `PlanChecksResponseSchema` for B-79: `{ ok, problems[] }`, each problem with `code`, `messageKey` (`budget.plan_check.*`), `params` and `link` (`tab` `cycle|categories`, `entityId`, `field`). `code` stays a free string so new problem codes need no contract change.
- `POST /budget/sheet/cells` keeps one response shape: `BudgetSheetCellEditResponseSchema` is a superset of `CellEditResponseSchema` (`status`, `reason`, `offer`) with optional `stored`, `capped` and `requested`. `CellEditResponseSchema` stays valid for the sync readback and every old answer still parses. `CategoryWriteResponseSchema` belongs to the structured category write route that B-27 adds (add, delete, spread), not to the cells route. The write routes themselves are added by the service issues.

## Consequences

The accounts-tab response is unchanged. The service issues implement the routes against these schemas; the gateway route-contract test validates samples.
