# ADR 0146: notify collects the signing and channel action items

Status: accepted (2026-12-23). Extends ADR 0142 and ADR 0144. Implements part of issue #1411.

## Context

After ADR 0144, `commitment_unsigned` and `channel_unhealthy` outside calendars had no producer.

## Decision

`notify` pulls them as it pulls the other kinds, from existing routes. No service pushes these sets, and no contract changes.

| Kind | Owner set, ref | Open while | Read from |
| --- | --- | --- | --- |
| `commitment_unsigned` | `budget`, cycle id | the cycle is running in its last week or later, closing or closed, and the next cycle has no `signedAt` (`budget.no_next_draft` counts as unsigned); due at the local start of the next cycle | `GET /budget/overview`, `GET /budget/sheet?cycle=next` |
| `channel_unhealthy` | `ai`, `llm_key` | the primary key is `valid: false`, or the degraded reason is `key_invalid` or `no_credit` | `GET /keys`, `GET /status/degraded` |
| `channel_unhealthy` | `ingest`, `bank_mail:<account id>` | mail is expected and its test is `failed` | `GET /bank-mail-settings` |
| `channel_unhealthy` | `notify`, `chat_bot` | a message the linked chat refused has no tries left, until the chat takes a message or a chat is linked | notify's own deliveries |

- As before, each owner set is replaced only when all of its reads succeed.
- The owner set `notify` now holds two things, so `sync` takes the items a call covers: collecting questions leaves the chat bot item, and the deliveries leave the questions.
- The chat bot item is the record of a failing chat, because delivery retries live in memory. It covers routine and review messages, their held digest, questions (which are sent once) and the action item digest. Only a refusal by the chat opens it; another failure around a delivery, such as writing the message list, does not.

`setup_incomplete` is deferred until a user can resolve it: no reachable screen writes the identity settings that answer the setup questions. It needs either schedule wake and sleep edits reflected in identity, or an active user able to reopen wizard step 2.

## Consequences

- A collection calls `ai` and `ingest` as well, side by side, within the same deadline.
- The degraded state of `ai` is in memory: after its restart the item goes until a model call fails again.
- A chat that fails only on direct answers (chat replies, wake and calendar messages) does not open the item.
