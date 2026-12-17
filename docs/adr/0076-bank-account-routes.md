# ADR 0076: Bank account routes and the unassigned account of a draft category

Status: accepted (2026-12-17). MW-379, #949.

## Context

No route listed, added, edited or deleted a bank account (gap B-05), and the first cycle draft held three accounts with made-up details that a real user must never see. Without those accounts a draft category has no account, but `BudgetCategorySchema.bankAccountId` is a required id.

## Decision

Routes of `budget`, forwarded by the gateway under its existing `/budget` prefix:

| Route | Request | Response |
| --- | --- | --- |
| `GET /budget/accounts` | none | `BankAccountListResponseSchema` |
| `POST /budget/accounts` | `CreateBankAccountRequestSchema` | 201 `BankAccountResponseSchema` |
| `PUT /budget/accounts/:id` | `UpdateBankAccountRequestSchema` | `BankAccountResponseSchema` |
| `DELETE /budget/accounts/:id` | none | `DeleteBankAccountResponseSchema` |

- Every response carries the number only as `accountNumberMasked`. A request number has 6 to 19 digits, so the four shown digits are never the whole number.
- An edit sends every field; only `accountNumber` may be left out, which keeps the stored one.
- `UNASSIGNED_ACCOUNT_ID` (`unassigned`) is the `bankAccountId` of a draft category whose account is not entered yet. A reader treats any id that no listed account has as "no account".
- `ACCOUNT_CODE_PATTERN`: 2 to 4 letters. Stored in upper case.

Errors are `{ ok: false, error: { code, details?: { field } } }`:

| Code | Status | `field` |
| --- | --- | --- |
| `budget.account_invalid` | 400 | the first invalid field, absent for an unreadable body |
| `budget.account_code_invalid`, `budget.account_code_reserved` | 400 | `code` |
| `budget.account_code_taken` (another account or a category) | 409 | `code` |
| `budget.account_locked` | 409 | `code` or `kind` |
| `budget.account_holds_categories`, `budget.account_in_use` (booked records point to it) | 409 | none |
| `budget.account_not_found`, `budget.cycle_not_found` | 404 | none |
| `unauthorized` | 401 | none |

`budget.account_locked`: for an account that holds categories, `kind` is fixed once the cycle left `draft`, and `code` is fixed while the cycle is `awaiting_funds`, because the funding memo to type in the banking app holds it.

## Consequences

- `ingest` and `identity` are unchanged. They can read the list route.
- The list is empty until the user enters an account. Sample accounts exist only where the demo seed or a test asks for them.
- `budget` still keeps records in memory, so there is nothing to migrate. When the Drizzle store arrives, the account number column needs a decision on encryption at rest.
