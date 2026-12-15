# ADR 0033: evidence settings in the registry

Status: accepted (2026-12-15). Implements issue #626 (`docs/spec/12-rules.md`, "Evidence"; `docs/spec/02-defaults.md`).

## Context

`docs/spec/02-defaults.md` lists `evidence.max_file_mb`, `evidence.review_max_hours` and `evidence.retention_days`, but the settings registry in `packages/contracts` had no such keys. The evidence upload in `rules` must read them as settings and never hard-code them (principle 1).

## Decision

Add three admin-scope settings owned by `rules`, with the defaults of the spec: `evidence.max_file_mb` (10), `evidence.review_max_hours` (24), `evidence.retention_days` (30). All are positive integers.

## Consequences

- Additive: no existing key or event changes.
- `rules` reads them through its settings port and falls back to the registry defaults.
