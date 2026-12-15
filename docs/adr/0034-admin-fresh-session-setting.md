# ADR 0034: admin fresh-session setting in the registry

Status: accepted (2026-12-15). Implements issue #619 (`docs/spec/50-admin.md`, sections 1 and 2; `docs/spec/02-defaults.md`).

## Context

`docs/spec/02-defaults.md` lists `admin.fresh_session_minutes` (30), but the settings registry in `packages/contracts` had no such key. Admin screens need a sign-in within that window, and the value must be a setting, never a hard-coded number (principle 1).

## Decision

Add the admin-scope setting `admin.fresh_session_minutes` (positive integer, default 30), owned by `identity`. `POST /sessions/verify` reports `fresh` (the session was created within the window). The gateway answers 401 `gateway.fresh_session_required` on admin paths when `fresh` is not true.

## Consequences

- Additive: no existing key or event changes.
- The gateway fails closed: a verify answer without `fresh` is treated as stale for admin paths.
