# ADR 0140: last four characters of a saved API key

Status: accepted (2026-12-23). #1454.

## Context

Settings has to show which key is saved. The owner's answer to Q-0037 (1): show only the last four characters, stored apart from the key when it is saved. The key itself never reaches the browser.

## Decision

- `LlmKeyViewSchema` gets `lastFour`: exactly four characters, or null. It is optional, like `lastTest`.
- `ai` takes the characters from the plaintext at save time and keeps them in `ai.llm_key.last_four`. Reading a key list never decrypts a key.
- A key shorter than 16 characters (after trimming) gets no hint, so at most a quarter of a key is ever shown. This is a safety limit, not a user setting.
- Keys saved earlier have no hint. There is no backfill; saving the key again adds one.

## Consequences

- One nullable column, so existing rows and clients keep working.
- The hint is stored in clear text under the same row-level security as the rest of the row.
- The web still shows a fixed mask until #688 is followed up.
