# ADR 0136: Test message to a linked chat bot

Status: accepted (2026-12-22). MW-599 (#1421), gap B-03. Spec: `docs/spec/31-notify.md`, `docs/spec/60-web.md` section 11.

## Context

The settings screen has "Send a test message" for the chat channel, and `notify` had no route for it.

## Decision

- `POST /channels/{telegram,discord}/test`, no body, sends one message to that channel. The response is `SendTestMessageResponseSchema`, `{ delivered: true }`. The gateway already forwards it under `/api/notify`.
- Without a confirmed link: `notify.not_linked` (409), nothing is sent or recorded. When the channel does not take the message: `notify.not_delivered` (502).
- The message is `notify.test_message` in the user's profile language, read from `identity` (`GET /profile/locale`). When that cannot be read, `UI_LANGUAGE` is used.
- It is sent at once, also in quiet hours, because the user asked for it. There is one attempt: no retries and no `notify.delivery_failed`, since the caller gets the outcome.
- Like every message it is listed in Messages, also when delivery failed (spec 31 section 1).

## Consequences

Each request sends one message to the user's own chat; there is no rate limit. The other bot messages still use `UI_LANGUAGE`.
