# ADR 0079: Bank-mail settings routes and the model read of a test receipt

Status: accepted (2026-12-17). MW-382, #952.

## Context

The bank-mail routes of `ingest` were not mounted, had no contract schemas and did not check whose account they were given (gap B-65). The running service also registered no receipt layout and had no model-read path, so a user's first test receipt could never be read.

## Decision

Routes of `ingest`, forwarded by the gateway under its existing `/ingest` prefix:

| Route | Request | Response |
| --- | --- | --- |
| `GET /bank-mail-settings` | none | `BankMailSettingListResponseSchema` |
| `PUT /bank-mail-settings/:accountId` | `SaveBankMailSettingRequestSchema` | `BankMailSettingResponseSchema` |
| `POST /bank-mail-settings/:accountId/test` | none | `BankMailSettingResponseSchema` |

- The request names the sender address only (and `expectMail`, default true). The sender key comes from the admin map; the bank (`bankBin`) and the four-digit hint come from the account as `budget` lists it (`GET /budget/accounts`). The caller can set none of them.
- `ingest` reads that list to tell whether the account is the user's own. It needs `BUDGET_URL`.
- Errors: 400 `invalid_request`, 401 `unauthorized`, 404 `not_found` (an account that is not the user's, or a check without saved settings), 422 `unknown_sender` with `details.field = "senderAddress"`, 503 `ingest.budget_unavailable` and `ingest.identity_unavailable`.
- A change of sender, bank or account digits sets the test state back to `never_tested`.
- A receipt answers a check when its DKIM-checked sender matches, the account digits it prints end in the same digits (at least three), and the mail arrived within `ingest.test_read_timeout_minutes` (the user's own value) after the start. A check is claimed atomically, so it is answered once.
- The running service now learns layouts: an unknown one emits `template.read_requested`, and `ingest` consumes `ai.template_read_result`, verifying every fact against the mail. A model read that answers a check books nothing, even with `ingest.template_first_confirmation` off.
- Settings are kept in PostgreSQL (`ingest.bank_mail_setting`, row-level security).

## Consequences

- Additive contract change; no existing schema or event changes.
- Receipts and learned layouts are still in memory: a model read pending across a restart is lost and the check times out.
- The dev runner mounts the routes but delivers no `template.read_requested` to `ai`, so there a test receipt is read only through a registered template.
