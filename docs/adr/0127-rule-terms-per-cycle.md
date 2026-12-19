# ADR 0127: Rule terms per budget cycle

Status: accepted (2026-12-19). #1330, MW-543.

## Context

The budget sheet shows the rewards and penalties of the running cycle and of the drafted next one. The signed values were not readable, the settings lock of a signed cycle (MW-534) also refused preparing the next cycle, and the deduction order held category ids of the current cycle, which a draft replaces with new ids.

## Decision

- Add `RuleTermsSchema`, `RuleTermsResponseSchema` and `UpdateRuleTermRequestSchema`.
- `identity` serves `GET /settings/rule-terms?cycle=current|next` and `PUT /settings/rule-terms` (always the next draft). The seven terms are tiers, weekly cap, withdrawal extra percent, clean streak days, reward amount, deduction order and unlock condition.
- A write is kept apart from the settings in force, with the draft's cycle sequence. It is used when that cycle or a later one is signed, and becomes the setting once the signed cycle is the current one. `PUT /settings` and its lock are unchanged; a later `PUT /settings` of the same key replaces the pending value.
- The pending deduction order is kept as category origins (the id a category was first copied from, recorded by `budget` on each copy) and resolved to the ids of the cycle it is read or signed for. Only the listed categories are used.
- Internal routes, not behind the gateway: `budget` `GET /internal/rule-context`; `rules` `GET /internal/signed-terms`; `identity` `GET /internal/rule-terms/settings` (the settings a cycle is signed with) and `POST /internal/rule-terms/apply`. The gateway answers 404 for `/api/internal/*`.

## Consequences

`rules` needs `identity`, and `identity` needs `budget`, to sign a cycle; when either cannot be read nothing is stored.
