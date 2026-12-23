# ADR 0146: notify collects the setup, signing and channel action items

Status: accepted (2026-12-23). Extends ADR 0142 and ADR 0144. Completes issue #1411.

## Context

After ADR 0144, `setup_incomplete`, `commitment_unsigned` and `channel_unhealthy` outside calendars had no producer.

## Decision

`notify` pulls them as it pulls the other kinds, from existing routes. No service pushes these sets, and no contract changes.

| Kind | Owner set, ref | Open while | Read from |
| --- | --- | --- | --- |
| `setup_incomplete` | `identity`, `setup-questions` | the account is active, the step `qa_templates` is recorded skipped and every setup-answer setting holds its default | `GET /internal/users`, `GET /onboarding/steps/qa_templates`, `GET /settings` |
| `commitment_unsigned` | `budget`, cycle id | the cycle is running in its last week or later, closing or closed, and the next cycle has no `signedAt` (`budget.no_next_draft` counts as unsigned); due at the local start of the next cycle | `GET /budget/overview`, `GET /budget/sheet?cycle=next` |
| `channel_unhealthy` | `ai`, `llm_key` | the primary key is `valid: false`, or the degraded reason is `key_invalid` or `no_credit` | `GET /keys`, `GET /status/degraded` |
| `channel_unhealthy` | `ingest`, `bank_mail:<account id>` | mail is expected and its test is `failed` | `GET /bank-mail-settings` |
| `channel_unhealthy` | `notify`, `chat_bot` | a message the linked chat refused has no tries left, until the chat takes a message or a chat is linked | notify's own deliveries |

- `notify` keeps its own copy of identity's list of setup-answer settings; a test compares the two.
- As before, each owner set is replaced only when all of its reads succeed.
- The owner set `notify` now holds two things, so `sync` takes the items a call covers: collecting questions leaves the chat bot item, and the deliveries leave the questions.
- The chat bot item is the record of a failing chat, because delivery retries live in memory. It covers routine and review messages, their held digest, questions (which are sent once) and the action item digest.

## Consequences

- A collection calls `identity`, `ai` and `ingest` as well, side by side, within the same deadline.
- A setup answer equal to the default cannot be told from no answer.
- The degraded state of `ai` is in memory: after its restart the item goes until a model call fails again.
- A chat that fails only on direct answers (chat replies, wake and calendar messages) does not open the item.
