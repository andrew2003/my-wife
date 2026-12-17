# ADR 0073: Forwarding address, pending-code schema and the mounted inbound pipeline

Status: accepted (2026-12-17). MW-381, #951.

## Context

First-time setup step 4 shows the user's own forwarding address and Gmail's confirmation code (gap B-06). No route returned the address, `GET /forwarding/pending` had no response schema, and `ingest` mounted neither the webhook nor any user route outside tests. The webhook also had no way in from outside: the tunnel reaches only the web app, and the gateway asked for a session on every `/api/ingest` path.

## Decision

- Contracts (`packages/contracts/src/ingest/api.ts`) add `ForwardingPendingResponseSchema`: `okOrError({ pendingConfirmationCode, confirmationLink, confirmationExpiresAt })`, each nullable. `ForwardingAddressResponseSchema` is used as it is.
- `GET /forwarding/address` answers `u-<token>@in.<DOMAIN>`. The token is 20 random hex characters, created at the first read and never changed. Address and pending code are kept in PostgreSQL with row-level security; a lookup by token may read only the row of that token.
- The gateway forwards `POST /api/ingest/webhook/inbound-email` without a session, with no header but `content-type` and `x-ingest-secret`. `ingest` checks the secret.
- New configuration of `ingest`: `INGEST_WEBHOOK_SECRET` and `DOMAIN`. Without the secret every mail is refused; without the domain the address route answers 503 `ingest.forwarding_unavailable`.
- Consent, the sender map and the user's `ingest.hold_match_window_hours` are read from `identity` for each mail. A failed read answers 503 `ingest.identity_unavailable` and stores nothing, so the mail can be delivered again.

## Consequences

- The mail worker (outside this repository) must retry on 5xx.
- `ingest` now applies `services/ingest/migrations` at startup. Receipts, learned templates and bank-mail settings are still in memory.
- The dev runner keeps addresses and codes in memory, like its other stores.
