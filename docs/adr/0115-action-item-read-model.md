# ADR 0115: Action item read model for the To do screen

Status: accepted (2026-12-19). MW-508, backlog B-100. Spec: `docs/spec/31-notify.md` section 4, `docs/web-data-map.md` (To do).

## Context

`GET /action-items` returns the open items only. The To do screen also needs which items the bot already messaged separately, which items the next digest would mention, how many items were resolved today, and a preview of the next digest. The digest rule is code, so the web may not judge it. The store was in memory, so these facts were lost on a restart, and `sync` deleted resolved items.

## Decision

Contract (`packages/contracts/src/notify/api.ts`, additive; `ActionItemSchema` is unchanged):

- `ActionItemViewSchema` extends the item with `messagedAt` (ISO time of the last separate bot message, or null) and `inNextDigest` (boolean).
- `ActionItemsResponseSchema` data gains `doneTodayCount` (items resolved since local midnight in `calendar.time_zone`) and `nextDigest` (`{ itemCount, message: MessageRef }`, or null when nothing would be sent). All new fields have defaults, so older payloads still parse.

Service: notify keeps its items in a `notify.action_item` table (one row per user and item key). A resolved item keeps a `resolved_at` instead of being deleted; resolved rows older than two days are pruned on `sync`. `inNextDigest` and `nextDigest` use the same predicate as `runDigest`: an item not yet mentioned, or one whose due time is within `notify.todo_due_reminder_hours` and not yet re-mentioned. `messagedAt` is set by `markMessaged` when a separate message about the item is sent; it also counts as a mention for the digest rule.

## Consequences

The web reads the To do tiles, row chips and digest box from one response. Sending the separate message and scheduling the digest job stay with B-101.
