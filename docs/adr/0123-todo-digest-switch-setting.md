# ADR 0123: Setting that switches the to-handle digest on or off

Status: accepted (2026-12-19). MW-524, backlog B-115. Spec: `docs/spec/31-notify.md` section 4.

## Context

The Settings screen has a switch "To handle digest", but no setting key held it.

## Decision

- Add `notify.todo_digest_enabled` to the settings registry: boolean, default `true`, user scope, owner `notify`. The change is additive; `GET` and `PUT /api/settings` serve it without new routes.
- `notify` reads it from identity (`GET /settings`) each time it decides about an action-item digest. When off, no action-item digest is sent and the To do view previews none (`nextDigest` null, `inNextDigest` false). Items are not marked as messaged, so they are mentioned once the switch is on again.
- When identity cannot be read at digest time, no digest is sent; a later digest picks the items up.
- The switch covers the action-item digest only, not the other non-urgent messages batched into the morning and evening digests.
