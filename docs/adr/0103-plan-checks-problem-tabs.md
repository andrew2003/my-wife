# ADR 0103: Plan checks link to the accounts and rules tabs

Status: accepted (2026-12-19). #1174, MW-479 (backend gap B-79). Spec: `docs/spec/60-web.md` section 7 (budget sheet, checks box). Extends ADR 0099.

## Context

ADR 0099 let a plan problem link only to the `cycle` or `categories` tab. The checks box also lists problems of the bank accounts tab (a penalty savings account managing a category) and of the rewards and penalties tab (no want category to deduct penalties from), so a link must be able to open those tabs.

## Decision

- `packages/contracts/src/budget/sheet.ts`: `PlanProblemSchema.link.tab` becomes `cycle | categories | accounts | rules`. Additive, no breaking change; `code` stays a free string.
- `budget` lists these problems with `messageKey` `budget.plan_check.<code>`: `total_zero`, `week_limits_below_total`, `week_limit_zero`, `category_amount_zero`, `category_code_missing`, `category_code_duplicate`, `category_code_reserved`, `no_want_category` (tab `rules`), `penalty_savings_manages_category` (tab `accounts`, `entityId` the account), next to the earlier codes.
- The weeks must now add up exactly to the cycle total: a sum below it is a problem too (`week_limits_below_total`). This replaces the under-sum allowance of the 2026-12-15 decision; the issue's acceptance criteria require it, and the spec line now says the weeks add up to the cycle total.
- Codes are compared case-insensitively after trimming; the reserved list is `RESERVED_SHORT_CODES`.

- The built-in penalties category (sample key `penalties`) is exempt from `category_amount_zero` and `penalty_savings_manages_category`: it lives on the penalty savings account and starts at 0 because it only receives penalty money.

## Consequences

Any problem still blocks signing (`budget.plan_invalid`). A draft whose weeks sum below the total can no longer be signed until the weeks are completed.
