# ADR 0128: Penalty preview and rule plan checks

Status: accepted (2026-12-19). #1331, MW-544.

## Context

The budget sheet has a "Try it" calculator and a checks box. The web may not compute a penalty, and the plan checks did not look at the rewards and penalties.

## Decision

- Add `PenaltyPreviewSchema` and `PenaltyPreviewResponseSchema`.
- `rules` serves `GET /penalties/preview?points=&cycle=current|next` with the pure weekly penalty function and no carried debt. It records nothing.
- `GET /budget/plan/checks` adds the problems of the rule terms of the viewed cycle, linked to the `rules` tab. `no_want_category` links to `categories`. `PlanProblemSchema` is unchanged.
- Both read the terms from `identity` `GET /settings/rule-terms` (ADR 0127). When they cannot be read the answer is 503, never a guessed result.

- Equal amounts on rising tiers are accepted; only a smaller amount is a problem. `tier` and `previous` are row numbers counted from 1.
- `firstCategoryId` is the first of the cycle's deduction order and is null when nothing would be paid.

## Consequences

`budget` and `rules` need `identity` to answer these two reads. Approval and signing do not run the rule checks yet (B-128).
