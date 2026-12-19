# ADR 0119: Inbox meta line and question option labels

Status: accepted (2026-12-19). MW-514, backlog B-105. Spec: `docs/web-data-map.md` (Messages).

## Context

The meta line under each message shows the delivery ("sent to Telegram"), the digest kind (morning or evening) and, for an answered question, what the user answered and where. `InboxItemSchema` carried none of these. `QuestionOptionSchema.labelKey` is documented as a locale key, but budget fills it with the category name, so the web had to guess.

## Decision

Contract (additive; old readers and samples still parse):

- `QuestionOptionSchema` gains an optional literal `label`. `labelKey` stays for old writers.
- `InboxDeliverySchema`: `telegram`, `discord`, `inbox`. `inbox` means the message was only recorded on the site, because no chat is linked or delivery failed.
- `InboxItemSchema` gains `delivery` (null for a user message), `digestKind` (`morning`, `evening`, else null) and `answer` (`value`, `label`, `channel` of an answered question, else null).

Service (notify):

- On read, every option gets a `label`: the literal `label` when set, else the text of `labelKey` when it is a key of the notify locale file, else `labelKey` itself (user data such as a category name).
- The chat adapter that accepted a message decides `delivery`; the dispatcher records the channel `deliver` returns and `inbox` after a failed delivery.
- `digestKind` follows the digest message key (`notify.digest.morning`, `notify.digest.evening`).
- The first accepted answer, from the site or a chat, is stored on the question item with its channel.

## Consequences

Budget may start sending `label` later; until then the fallback gives the same text. The data is kept with the in-memory inbox, like the rest of the thread.
