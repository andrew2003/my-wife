# ADR 0121: Stickers in the message thread

Status: accepted (2026-12-19). MW-521, backlog B-112. Spec: `docs/web-data-map.md` (Messages); owner decision Q-B option A.

## Context

The web lets the user send a sticker. No contract field or route carried one: `ChatMessageRequestSchema` and `RecordThreadEntryRequestSchema` took text only and `InboxItemSchema` had no sticker.

## Decision

Contract (additive only):

- `StickerSchema`: `bear_hug`, `cheer`, `puzzled`, `sleepy`. The art per expression set stays private in the web; nothing about art is stored.
- `ChatMessageRequestSchema`: `text` becomes optional and `sticker` is added; exactly one of the two is required.
- `RecordThreadEntryRequestSchema.sticker` (optional). A sticker entry carries the sticker name in `text`, so `text` stays required.
- `InboxItemSchema.sticker` (default null).

Services:

- ai records the user sticker entry and a bot reply from locale keys (`chat.sticker_sleepy`, `chat.sticker_reply`, `vi` and `en`), with no LLM call and no command parsing.
- notify stores the sticker on the thread entry and returns it on the inbox item.
- Chat relay uses the sticker name as text; web-origin thread entries are not pushed to Telegram or Discord today, so nothing new is relayed.

## Consequences

Existing text requests and stored items stay valid. `sleepy` gets its own reply, the other three share one.
