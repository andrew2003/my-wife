# ADR 0134: A digest counts as a message about an action item

Status: accepted (2026-12-22). MW-286 (#684), backlog B-129. Spec: `docs/spec/31-notify.md` section 4. Amends ADR 0115.

## Context

`ActionItemViewSchema.messagedAt` held only the time of a separate bot message about an item. The action-item digest recorded that an item was mentioned, but no time. After the first digest the To do screen got `messagedAt: null` and `inNextDigest: false` for every item it had sent, so it could show no chip and could not count them.

## Decision

`messagedAt` is the time the bot last messaged about the item, either on its own or in an action-item digest (Q-BM, option A). `runDigest` stamps it on every item it sends, after the digest was sent. A later digest that mentions the item again (due reminder) moves the time. The schema does not change, only the meaning of the field. No separate digest-time field is added, because the screen shows one chip text and one tile for both kinds of message.

`inNextDigest` is unchanged: it already uses the same rule as `runDigest`.

The time is stored in the existing `notify.action_item.messaged_at` column, so no migration is needed.

## Consequences

Readers cannot tell a digest mention from a separate message. Items sent in a digest before this change keep `messagedAt: null`, because the time of that digest was not recorded.
