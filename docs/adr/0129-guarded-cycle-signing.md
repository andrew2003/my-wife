# ADR 0129: Signing a cycle in one guarded step

Status: accepted (2026-12-19). #1332, MW-545.

## Context

`POST /contracts/sign` stored an immutable contract without checking the plan or the bank accounts, nothing approved a signed draft, a signed draft stayed editable and no read said it was signed.

## Decision

- The public route stays `POST /contracts/sign`. Before storing, `rules` calls `budget` `POST /internal/cycle-sign/begin`, and afterwards `POST /internal/cycle-sign/end`. Refusals reach the caller unchanged: 404 `budget.cycle_not_found`, 409 `budget.plan_invalid` with `details.problems`, 409 `budget.account_unconfirmed` with `details.accountIds`, 503 `budget.terms_unavailable`. When `budget` cannot be read, nothing is stored.
- `begin` locks the draft until `end`, at most 60 seconds. `identity` refuses `PUT /settings/rule-terms` for 30 seconds after it served the settings the next cycle is signed with.
- `budget` approves a signed draft at once when the previous cycle is closed, otherwise on a later due-cycle run. `POST /budget/cycles/approve` answers the same contract again with 200.
- `BudgetSheetCycleSchema` gains the optional `signedAt`.
- A signed draft refuses the plan and category writes of a running cycle (a name stays editable), a change of code or kind of an account it uses, and the deletion of that account.
- `GET /budget/funding?cycle=next` of a signed draft has QR payloads. Money received with its funding code is recorded under that cycle, left out of the running cycle's overview, and opens the cycle after its approval when it covers every account. Money received before the signature counts from the signature on (#1340).

## Consequences

`rules` needs `budget` to sign a draft. Cycles `rules` has already opened, and users with no budget, are signed without the check. The internal routes are not behind the gateway.
