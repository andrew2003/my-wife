# ADR 0152: an evidence refusal names why the file was not read

Status: accepted (2026-12-24). #1634.

## Context

A provider failure, the provider timeout in `ai`, the daily token cap, a missing key and an unreachable `ai` all reached the user as `rules.evidence_no_datetime`, which says the file is unreadable. The user could replace a good file instead of fixing the cause before the fault deadline.

## Decision

- `AnswerFaultErrorCodeSchema` gains `rules.evidence_token_cap`, `rules.evidence_no_key` and `rules.evidence_reading_failed`. A provider timeout uses the existing `rules.evidence_read_timeout`.
- `POST /evidence/read` of `ai` answers `key_unusable` (409: no key, a key the provider refused with 401 or 403, or that Google refused with 400 and reason `API_KEY_INVALID`, a provider or model list that cannot read files) and `reading_timeout` (504) apart from `reading_failed`.
- `rules` calls a file unreadable only when `ai` read it and found no usable time. Every other failure, including a consent that could not be checked, is one of the codes above. Nothing is stored and the fault does not change.

## Consequences

- A provider that rejects a request because of the file itself (too large for it, damaged) is reported as `rules.evidence_reading_failed`: the status alone does not tell that apart from other rejected requests.
- A reply of the model without the asked shape still counts as an unreadable file. A 200 reply with no model text is a failed read, not an unreadable file.
