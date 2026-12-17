# 0066. A setting for the default total of the first cycle

- Status: accepted
- Date: 2026-12-17
- Issue: #897 (MW-350)

## Context

The first cycle draft must use the budget per cycle answered in setup, and otherwise a
configurable default that the web can read. The default was a constant in `services/budget`.
`budget.cycle_total_vnd` cannot hold it: its default 0 means "not given" (ADR 0065).

## Decision

Add one key to the settings registry.

| Key                               | Value                | Default    | Scope | Owner  |
| --------------------------------- | -------------------- | ---------- | ----- | ------ |
| `budget.default_cycle_total_vnd`  | integer VND, above 0 | 10,000,000 | user  | budget |

The draft total is `budget.cycle_total_vnd` when above 0, else this key. The web reads both
through the existing `GET /settings`, so no route or schema changes. It is not a setup answer.

## Consequences

- The constant `DEFAULT_SAMPLE_TOTAL_VND` is gone.
- A draft already generated does not change when either key changes (spec 60 section 4).
