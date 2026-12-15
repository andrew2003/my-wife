# ADR 0038: receipt.test_read event and test-read timeout setting

Status: accepted (2026-12-15). Implements issue #645 (`docs/spec/11-ingest.md`, section 1; `docs/spec/02-defaults.md`).

## Context

The test-transaction check of a bank account ends when `ingest` reads a receipt for that account and emits `receipt.test_read`. After `ingest.test_read_timeout_minutes` (default 30, user scope) the check fails. Neither the event nor the setting existed in `packages/contracts`, but the pipeline publishes only schema-valid events and the timeout must be a setting, never a hard-coded number.

## Decision

- Add the ingest-scope setting `ingest.test_read_timeout_minutes` (positive integer, default 30).
- Add the event `receipt.test_read` with payload `receiptId`, `bankAccountId`, `bankAccountHint` and `sender`. It carries no amount, reference or memo.

## Consequences

- Additive: no existing key, event or payload changes.
- The bank-mail settings and their test state (`never_tested`, `waiting`, `read`, `failed`) stay inside `services/ingest`; the budget service learns of a passed check from the event.
