# ADR 0029: Bank account details in the `BankAccount` contract

Status: accepted (2026-12-15). Implements issue #637 (MW-239); spec `docs/spec/10-budget.md`, section 1.

## Context

The spec lists `bank_bin`, `account_number` (full, for the VietQR payload), `holder_name`, `mail_sender` and `mail_subject_keyword` on `bank_account`, but `BankAccountSchema` only had name, code, kind and the confirmation flag. `budget` therefore had to read the destination of a transfer QR from an outside resolver.

## Decision

1. Add `bankBin` (six digits), `accountNumber` (1 to 19 digits), `holderName`, `mailSender` and `mailSubjectKeyword` to `BankAccountSchema`. All are required; the two mail fields may be empty strings until the user fills them in.
2. The full number stays inside `budget`. Every view that leaves the service (budget sheet, logs, audit details) carries only a masked number (last four digits).
3. Sample and demo accounts use made-up numbers on the reserved test BIN `970400`.

## Consequences

- `packages/test-kit` seed accounts gain the new fields (made-up values).
- Consumers that build a `BankAccount` must supply the new fields.
4. `GET /budget/overview` returns `PublicBankAccountSchema` (no `accountNumber`, no raw number; `accountNumberMasked` instead). The other fields stay.

## Migration

`budget` keeps its records in memory only (no persisted accounts exist yet), so there is no stored data to migrate. When the Drizzle stores arrive, their migration must backfill the new columns before the fields become required.
