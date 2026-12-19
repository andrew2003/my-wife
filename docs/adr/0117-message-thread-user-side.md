# ADR 0117: The inbox holds the user's side of the conversation

Status: accepted (2026-12-19). MW-512, backlog B-32. Spec: `docs/web-data-map.md` (Messages).

## Context

The inbox listed only bot messages. A message the user sent, the bot's reply to it, and the answer to a quick reply were not recorded, so the Messages screen could not show the thread.

## Decision

Contract (additive; every new field has a default, so old readers and samples still parse):

- `MessageClassSchema` gains `reply`.
- `InboxItemSchema` gains `author` (`bot` | `user`, default `bot`), `text` (free text of a user message or a reply, default null) and `origin` (`web` | `telegram` | `discord`, default null; set only for a user item).
- New internal route `POST /thread/entries` (`RecordThreadEntryRequestSchema`, `RecordThreadEntryResponseSchema`): ai and the chat adapters record the user's text and the bot's reply. A `user` entry needs `origin`. It is idempotent on `id`. It is not added to the gateway route table, so the browser cannot call it.

Service (notify):

- A recorded entry is an inbox item of class `reply`, never delivered to a chat and never held for a digest. `messageKey` is `notify.thread.user` or `notify.thread.reply`, and the text is in `text`.
- Answering a quick reply (web or chat) records the chosen value as a user entry with the channel as origin, and a reply `notify.thread.answer_confirmed` as the owner's confirmation. Only the first accepted answer records.

## Consequences

ai calls `POST /thread/entries` from `POST /chat/message` and from the chat adapters (a later issue). Stickers follow Q-B.
