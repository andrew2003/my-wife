# ADR 0089: The bank account answers carry the funding code of the draft cycle

Status: accepted (2026-12-18). MW-465, #1092.

## Context

Setup step 4 shows, read-only, the code issued for each account (owner answer Q-0026, 2B). The answers of `/budget/accounts` carried `PublicBankAccount` only.

## Decision

- `BankAccountViewSchema` is `PublicBankAccount` plus the optional `fundingCode`. The list, create and update answers use it. `PublicBankAccount` and the other answers that carry it are unchanged.
- The code is `MW-F-C<seq>-<account code>`, built by `issueFundingCode`, the function the approval of a plan uses. `<seq>` is the sequence of the current cycle while it is `draft`, otherwise of the drafted next cycle.
- Every account gets it, also one that holds no category yet (at step 4 none may), although the approval asks for no transfer to such an account.
- Without a draft cycle the field is absent.
- The code is derived on each answer and not stored: while the cycle is a draft it follows an edit of the account code.

## Consequences

A client must not expect the field after the plan is approved. The codes of an approved cycle are read from `GET /budget/funding`.
