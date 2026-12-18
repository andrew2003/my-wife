# ADR 0107: Receipts waiting for template confirmation are anomalies

Status: accepted (2026-12-19). #1189, MW-490, gap B-86. Spec: `docs/spec/60-web.md` section 7 (budget), `docs/spec/11-ingest.md`.

## Context

A mail of a new bank layout is read once by the model and waits in `needs_confirmation` until the user answers "Correct" or "Wrong". The overview had no row for it with the read facts, and `GET /receipts/:id` and `POST /receipts/:id/confirm-template` had no response schemas.

## Decision

- `packages/contracts/src/budget/api.ts`: `ReceiptAwaitingConfirmationSchema` (`receiptId`, `reason`, `direction`, `amountVnd`, `occurredAt`, `memo`, `shortCode`) and `ConfirmationReasonSchema` (only `new_layout`). `AnomalyViewSchema` gets the optional `receipt` field, set on `needs_confirmation` rows only. Additive.
- `packages/contracts/src/ingest/api.ts`: `ReceiptViewResponseSchema` and `ConfirmTemplateResponseSchema`; no route behaviour changes.
- `budget` asks ingest (`GET /receipts/:id`) about each open unknown receipt and each held receipt without confirmed facts. One that ingest still holds in `needs_confirmation` replaces its row with a `needs_confirmation` row (`id` `confirm-<receiptId>`), so the receipt shows once. `reason` is always `new_layout`: ingest gives no sign that tells a demoted template apart, and a template id on a receipt marks a correctly parsed one. `shortCode` is the category whose planned transfer code the memo holds, else null; the memo is matched as data.
- A receipt ingest cannot be asked about keeps its old row, so an ingest outage never hides an anomaly.
- Nothing is booked here. "Wrong" leaves the receipt unbooked and "Correct" remembers the template, both unchanged in ingest.

## Consequences

The gateway route-contract test validates both ingest routes and the new overview row.
