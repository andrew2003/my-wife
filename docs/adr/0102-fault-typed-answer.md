# ADR 0102: Answer a fault with a typed reason and evidence

Status: accepted (2026-12-19). #1182, MW-483, gap B-81. Spec: `docs/spec/60-web.md` section 7 (budget, faults and penalties tab).

## Context

`POST /faults/:id/answer` took `{ reasonRef, files[] }` where `reasonRef` is a monitor ticket id, with no schema, no chosen evidence kind and no way to show the reason text back. `ListFaultsResponseSchema` did not declare the `nextCursor` the route already returned.

## Decision

Additive only, so existing senders and entries stay valid.

- `rules/enums.ts`: `EvidenceKindSchema` (the kinds that existed only in `services/rules`).
- `FaultEntrySchema` gains optional `reasonText`, `evidenceKind`, `evidenceCount` and `silentPoints`. `silentPoints` is computed by code from the weight snapshot and the settings kept with the fault.
- New `AnswerFaultRequestSchema` (`reasonText`, `evidenceKind` or null, `files[]`), `AnswerFaultResponseSchema` and `AnswerFaultErrorCodeSchema`. The route takes the typed body when `reasonText` is present and still accepts the old `{ reasonRef, files }` body until its callers move.
- The reason text is untrusted user text: trimmed, stored and shown as text only. A typed reason gets its own reference.
- A kind the fault type does not accept, or a file that reads as another kind than the chosen one, is refused with `rules.evidence_kind_not_accepted` before anything is stored; a kind with no file gives `rules.evidence_missing`; a blank reason gives `rules.reason_required`. Refusals change nothing and add no audit record.
- The reason text, kind and file count are stored on the fault and written into the audit record of the transition.
- `ListFaultsResponseSchema` declares `nextCursor` (null on the last page); `ListFaultsQuerySchema` gains `limit` and `cursor`.

## Consequences

No breaking change and no migration (entries are stored as JSON). Entries from before this change read as `reasonText` null, `evidenceKind` null and `evidenceCount` 0.
