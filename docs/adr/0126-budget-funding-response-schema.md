# ADR 0126: Response schema of the funding list, and the next cycle

Status: accepted (2026-12-19). #1327, MW-542.

## Context

`GET /budget/funding` answered a shape that only `budget` declared (`FundingAccountView`) and the web declared again, so the route-contract test could not check it. The budget sheet also needs the transfer list of the drafted next cycle, and the route ignored `cycle=next`.

## Decision

- Add `FundingAccountSchema` and `BudgetFundingResponseSchema`: `okOrError({ cycle, accounts })`. They describe what `budget` already answers for the current cycle.
- `GET /budget/funding` takes `cycle=current|next` like the other budget sheet routes (default `current`; any other value is 400).
- `cycle=next` answers the draft cycle with one row per account that holds categories, its funding code as the memo, `funded: false` and no `qrPayload`: the amounts of an unsigned cycle are not final. Without a draft it is `404 budget.no_next_draft`.

## Consequences

The web can drop its own copy of the schema (`apps/web/lib/funding.ts`); it keeps working as it is, because the current cycle answer is unchanged.
