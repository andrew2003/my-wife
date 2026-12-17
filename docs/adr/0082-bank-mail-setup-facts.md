# ADR 0082: Bank mail setup passes on account and test-read facts

Status: accepted (2026-12-17). MW-385, #955.

## Context

Step 4 of first-time setup has four tasks: commitment, accounts, forwarding confirmed, test read. ADR 0074 added an item for the first and the third. The accounts had no item, and `mail_forwarding` had no real check, so no `onboarding` account could finish (gap B-66).

## Decision

- `OnboardingStepSchema` gains `bank_accounts`, a required item listed between `receipt_email_commitment` and `forwarding_confirmation`. `mail_forwarding` stands for the test read.
- `identity` reads the facts over internal REST when progress is read (the ADR 0070 pattern): `GET /budget/accounts` and `GET /bank-mail-settings` of `ingest`, both as the user. Nothing is stored.
- `bank_accounts` passes with at least one `penalty_savings` and one `spending` account that have every field entered.
- `mail_forwarding` passes when at least one such account of each kind also has a test check in state `read` for its current bank, last four digits and sender. Other accounts do not block it.
- Both fail closed: a recorded step, skipped or not, never stands in, and a service that cannot be read leaves the item pending. `GET /onboarding/checklist` follows the same rule for `mail_forwarding`; a recorded skip still shows there as `skipped`, as for other items.
- `identity` does not consume `receipt.test_read`. `budget` consumes it; `identity` asks `ingest` for the state. Spec 40 section 8 is aligned.

## Consequences

`missing` of `GET /onboarding/progress` and of the finish refusal can name `bank_accounts`. The web has to count it among the items of step 4. `identity` needs `BUDGET_URL` and `INGEST_URL` (Compose already sets them).
