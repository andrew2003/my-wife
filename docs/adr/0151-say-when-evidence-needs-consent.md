# ADR 0151: an evidence refusal names the missing consent

Status: accepted (2026-12-24). #1458.

## Context

Without the `evidence` consent, or with a consent for an older text (Q-0038), `ai` sends no file. `rules` reported that as `rules.evidence_no_datetime`, which tells the user the file is unreadable, so they could not know what to change before the fault deadline.

## Decision

- `AnswerFaultErrorCodeSchema` gains `rules.evidence_consent_required`. Nothing is stored and the fault does not change. Missing, revoked and outdated share the code: the user does the same thing for each.
- `ai` answers `consent_required` only when identity clearly says no. When identity gives no usable answer it answers `consent_unchecked` (still 403, still nothing sent), which `rules` treats like any other failed reading.
- From the fault deadline on, `rules` refuses the answer with `rules.fault_final` before any file is read, also while the fault still waits to be made final.
- The model is asked to copy only the lines that show the date, the time and what the file is, so a long document does not cut the reply. A time must still appear verbatim in the copied text.

## Consequences

- The web does not ask for the consent during upload; the text points to the privacy settings. Reversed by #1435: the fault answer form asks before it sends a file (`docs/decisions.md`, 2026-12-24).
- Other reasons a readable file is not read were still reported as `rules.evidence_no_datetime`; ADR 0152 names them.
