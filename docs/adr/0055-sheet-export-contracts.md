# ADR 0055: on-demand sheet export contracts

Status: accepted (2026-12-16). Implements issue #837 (`docs/spec/41-sync.md`, exports; `docs/spec/60-web.md`, section 6).

## Context

The timetable sheet offers an export to Google Sheets. `POST /sync/export` existed in code but was not wired, had no contract, created a new spreadsheet on every call and wrote one tab. The web also needs the last export time and link after a reload.

## Decision

- `packages/contracts` gains `SheetExportRequestSchema` (`{ kind: "timetable" | "history" }`), `SheetExportResponseSchema` (`{ export: { kind, url, exportedAt } }`) and `LastSheetExportResponseSchema` (the same, `export` nullable).
- `POST /api/sync/export` exports and returns the link and time. `GET /api/sync/export?kind=` returns the last successful export.
- `sync` keeps one spreadsheet per user and kind. A later timetable export overwrites its tabs: the sheet shows the current timetable. This replaces "a write of a new tab" in spec 41 for the timetable.
- A history export adds new tabs (weeks and cycles, named with the UTC export time), as the spec says: `budget` keeps one cycle per user, so overwriting would lose the earlier snapshot.
- An export is never read back.
- A real Sheets client must write values with `valueInputOption=RAW`: cells hold untrusted text.
- The timetable spreadsheet has three tabs: blocks in a day (today in the user's time zone), this week, and weekly review (of the week holding today, otherwise a "no review" line). The data comes from the existing `schedule` routes; `sync` reads no other schema.
- Errors: 409 `not_linked`, 502 `source_unavailable` (the data could not be read; nothing is written) and 502 `export_failed`.

## Consequences

- The export mapping is in memory, like the other `sync` stores: after a restart the next export creates a new spreadsheet.
- A real Google Sheets client is still missing. The development runner uses an in-memory fake, and the deployed service answers `not_linked`.
