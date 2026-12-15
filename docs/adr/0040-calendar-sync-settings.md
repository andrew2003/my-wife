# ADR 0040: calendar sync interval and content settings

Status: accepted (2026-12-15). Implements issue #651 (`docs/spec/41-sync.md`, section 3; `docs/spec/02-defaults.md`).

## Context

Calendar rules 3 and 4 name two user settings, `sync.calendar_auto_interval_minutes` (default 15) and `sync.calendar_content` (default `{blocks: true, routines: true, reminder_minutes: 10}`). Both are in the defaults table but were missing from the registry in `packages/contracts`, and sync code must read every business number from a setting.

## Decision

- Add `sync.calendar_auto_interval_minutes`: positive integer, default 15, user scope.
- Add `sync.calendar_content`: object with booleans `blocks` and `routines` and a non-negative integer `reminder_minutes` (0 means no reminder), default as above, user scope.

## Consequences

- Additive: no existing key changes. The content setting applies to every provider alike.
