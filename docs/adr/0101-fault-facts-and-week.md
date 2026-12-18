# ADR 0101: Block facts and the week on faults and penalties

Status: accepted (2026-12-19). #1181, MW-482. Spec: `docs/spec/60-web.md` section 7 (budget, faults and penalties tab).

## Context

The faults and penalties tab shows, for a fault opened from a monitor signal on a timetable block, the block title, the expected and the actual time, the time span and the week; a weekly penalty must name its week. The contract carried none of these, so the web could only show a type and a time.

## Decision

Additive and optional only, so existing entries and senders stay valid.

- `packages/contracts/src/rules/entities.ts`: new `FaultBlockFactsSchema` (`title`, `expectedAt`, `actualAt` nullable, `spanSeconds` nullable non-negative integer). `FaultEntrySchema` gains `block` (nullable, optional) and `weekFirstDay` (`YYYY-MM-DD`, nullable, optional). `PenaltyLedgerEntrySchema` gains `weekFirstDay` (nullable, optional).
- `packages/contracts/src/monitor/events.ts`: `fault.detected` gains an optional `block` (`title`, `expectedAt`, `actualAt`). The sender does not send a span.
- `rules` computes `spanSeconds` itself as the absolute distance between the two times, whole seconds, null when the block never started. The title is data from the user's own timetable and is shown as text only.
- `weekFirstDay` of a fault is the first local day of the user's week (`calendar.time_zone`, `calendar.week_start_day`) containing `occurredAt`; UTC Monday weeks when the calendar cannot be read. It is fixed when the fault opens.
- `weekFirstDay` of a penalty is the `firstDay` of the closed week for the `monitoring` source, null for every other source.
- Entries are stored as JSON, so no migration is needed. The monitor service filling `block` in `fault.detected` is a follow-up in that service; until then `block` is null.

## Consequences

No breaking change. Faults opened before this change have no `weekFirstDay` and no `block`; the web treats them as absent.
