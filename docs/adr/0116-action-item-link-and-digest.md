# ADR 0116: Messages name their action item, and the digest runs on a schedule

Status: accepted (2026-12-19). MW-509, backlog B-101. Spec: `docs/spec/31-notify.md` section 4, `docs/web-data-map.md` (To do). Follows ADR 0115.

## Context

The To do screen shows which items the bot already messaged separately, but no message recorded which action item it was about, so notify could not stamp `messagedAt`. The action-item digest (`runDigest`) had no caller, so it never ran at `notify.morning_digest_time` and `notify.evening_digest_time`. The text of `notify.todo_digest` was not the canvas sentence.

## Decision

Contract (additive, optional fields only):

- `OutboundMessageSchema` gains `actionItem?: { kind, ref }` (`ActionItemLinkSchema`).
- `AskPayloadSchema` (every `ask.*` event) gains the same optional `actionItem`.
- The owner of the item is the sending service (`sourceService`, or the publisher of the `ask.*` event), so `{ownerService, kind, ref}` identifies the item as in `sync`.

Service (notify):

- When a message or question that names an action item is delivered to a chat channel, notify calls `markMessaged` for it. This stamps `messagedAt` and counts as a mention for the digest rule. A message deferred to a digest or only kept in the inbox does not stamp it.
- A digest runner reads the user's `notify.morning_digest_time`, `notify.evening_digest_time` and `calendar.time_zone`, and once per local day and kind, after the time has been reached, runs `runDigest`. Items already messaged are skipped by the existing rule. A repeated run after a restart sends nothing, because the facts are stored. The job is a repeating BullMQ job like the question expiry sweep. It finds users through a read-only sweep policy on `notify.action_item` (migration `0004`).
- `notify.todo_digest` becomes "Honey, you still have {count} things to handle on the site." (`vi`: "Anh yêu ơi, anh còn {count} việc cần xử lý trên web nha."), the form of address following B-38. The text points to the To do page `/todo`.

## Consequences

Owners add `actionItem` to the messages and `ask.*` events they send about an item; this is a later change in each owner. The web preview of the digest uses the same key.
