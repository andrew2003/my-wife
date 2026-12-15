# ADR 0037: `loosening.effective_from` is an admin-scope setting

Status: accepted (2026-12-15). Implements issue #643 (`docs/spec/10-budget.md`, sections 2 and 3; `docs/spec/02-defaults.md`).

## Context

A user who could set `loosening.effective_from` to a shorter delay could weaken the loosening lock for their own commitments, which defeats the lock. The registry had the key at user scope.

## Decision

Change the scope of `loosening.effective_from` from `user` to `admin`. The default (`next_week`) and the allowed values are unchanged. The spec table in `02-defaults.md` is updated to match. Category amounts of a running cycle are fixed (owner answer A to Q-0014 point 7, audit S16): the budget service refuses the edit with reason `locked_cell`. To say where the change belongs, `CellEditResponseSchema` gets an optional `offer` field (enum, only `next_cycle`).

## Consequences

- Additive: one registry scope changes and one optional response field is added; no event or key changes, and existing clients ignore `offer`.
- Users can no longer write the key through the settings API; the admin screens can.
