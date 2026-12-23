# ADR 0032: Action items and the digest rule

Status: accepted (2026-12-15). Implements issue #622 (MW-224); spec `docs/spec/31-notify.md`, section 4. Amended by ADR 0142 (kinds that `notify` collects itself).

## Context

The spec defines "To do" action items and a digest rule, but the contract had no schema for them and the setting `notify.todo_due_reminder_hours` named in the digest rule was missing from the settings registry.

## Decision

1. Add `ActionItemKindSchema` (the ten kinds of the spec table) and `ActionItemSchema` (`kind`, `ownerService`, `ref`, `title` as a message key with params, `dueAt` nullable, `link`) to `packages/contracts/src/notify`. There is no read flag and no severity or informational field.
2. An item is identified by `(userId, ownerService, kind, ref)`.
3. Owning services report their complete current set with `SyncActionItemsRequestSchema`; `notify` replaces that owner's set, so a resolved item disappears on the next read. `ActionItemsResponseSchema` is the read shape.
4. Add the user setting `notify.todo_due_reminder_hours` (default 24, owner `notify`). An item already messaged is mentioned again only when its `dueAt` is within that many hours.
5. A message about an item is sent at most once per item, plus once more for the due reminder.

## Consequences

- `notify` keeps, per item, whether it was messaged and whether the due reminder was sent; this state is dropped when the item disappears, so an item that returns is treated as new.
- Owning services must push their set (REST) when it changes; the push is the only write path.

## Storage and exposure

- Action item state (the item set and the messaged flags) is in memory only for now; it is lost on restart, after which owners re-push their sets and items count as new. A persisted store comes with the Drizzle stores.
- `PUT /action-items` is an internal route for owning services. The gateway must not expose it to browsers; only `GET /action-items` may be proxied.
