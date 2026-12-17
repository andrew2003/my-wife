# ADR 0068: Chat bot routes, link code and webhook path

Status: accepted (2026-12-17). Completes the amendment of ADR 0022 (MW-361, #918).

## Decision

- Contracts (`packages/contracts/src/notify/api.ts`) describe the connect, status and confirm routes of both channels. No response carries a token or a link code; the Telegram and Discord connect responses no longer return `code` and `expiresAt`.
- `POST /channels/{telegram,discord}/confirm` `{ code }` answers `{ linked: true }`, or `notify.invalid_code` (400), `notify.code_expired` (400), `notify.too_many_attempts` (429) or `notify.event_unavailable` (503, nothing linked, the same code can be retried).
- The bot sends a code on `/start` in a private Telegram chat, or in an ephemeral reply to the Discord `/link` command, which has no option any more. A new code replaces the pending one. A code is valid for 15 minutes and 5 confirmations. Each user also has 10 confirmations per channel in 24 hours, which neither a new code nor new credentials reset: the owner of a bot can have codes sent to any chat of it.
- A Discord public key is accepted only when it is the application's `verify_key` (`GET /applications/@me`); otherwise the user could sign `/link` for any channel and read the code.
- The Telegram webhook also requires `X-Telegram-Bot-Api-Secret-Token`, which the gateway forwards.
- New credentials drop the earlier link of that channel; it returns when the new code is confirmed.
- The gateway forwards `POST /api/notify/webhooks/{telegram,discord}/:secret` without a session and byte for byte, because Discord signs the body. `notify` authenticates the request. Neither service logs these URLs.
- Bots, links and pending codes are stored in the `notify` schema with row-level security. Tokens are sealed with `SECRETS_MASTER_KEY`; codes and webhook secrets are keyed hashes. Without the key the channel routes are not mounted.

## Consequences

- The public webhook address is `<WEB_URL>/api/notify/...`; Telegram accepts only HTTPS, so a real bot needs a public deployment.
- Rotating `SECRETS_MASTER_KEY` requires users to connect their bots again.
