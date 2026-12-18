# ADR 0097: export of one budget history period

Status: accepted (2026-12-18). Extends ADR 0055. Implements issue #1164 (gap B-18, history part).

## Context

ADR 0055 exports the whole budget history in one call and reports one "last export". The history tab of the budget screen shows one button per closed cycle and per closed week, one "Export all" button, and a link per exported period. The web therefore needs to export one period, export every period of a mode, and read which periods are exported.

## Decision

- `packages/contracts` gains `SheetPeriodExportRequestSchema` (`{ mode: "cycle" | "week", cycleId?, weekIndex? }`), `SheetPeriodExportSchema` (`{ mode, cycleId, weekIndex | null, url, exportedAt }`) and `SheetPeriodExportsResponseSchema` (`{ periods: [...] }`). ADR 0055 schemas do not change.
- `POST /api/sync/export/periods` exports. A request with `cycleId` (and `weekIndex` for a week) exports that period; a request with only `mode` exports every listed period of the mode. The answer lists the periods written.
- `GET /api/sync/export/periods` lists every exported period with its `url` and `exportedAt`. A period never exported is absent, so the per-row link and the "all exported" label come from the server.
- Each period has its own spreadsheet with three tabs: summary, categories and transactions. A later export of the same period overwrites its tabs (a closed period does not change). The old whole-history export of ADR 0055 stays as it is.
- Categories and transactions of a period come from `GET /budget/history/export` (issue #1163). Both are optional there: a period without them writes a header row only.
- An unknown period answers 404 `period_not_found`. Other refusals are as in ADR 0055: 409 `not_linked`, 502 `source_unavailable`, 502 `export_failed`.
- An export is never read back; cells are written with `valueInputOption=RAW`.

## Consequences

- The period state is in memory, like the other `sync` export stores: after a restart the next export creates a new spreadsheet and the state is empty.
