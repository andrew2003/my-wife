# ADR 0022: Each user connects their own chat bot

Status: accepted (2026-12-15). Owner decision; replaces the single platform bot.

## Decision

Each user registers their own bot during first-time setup and enters its credentials: for Telegram the bot token and the bot username; for Discord the bot token, the application id and the public key. The link is proven by a six-digit code the user sends to that bot. The credentials are stored like every other user secret: encrypted at rest, decrypted only inside `notify`, never returned by an API and never logged.

`notify` receives updates by webhook only, one route per user with a secret path segment (Telegram) or signature verification with the user's public key (Discord interactions). It keeps no long-lived client per user: sending is a plain HTTPS call made with the user's token.

## Consequences

- The platform bot settings in the setup form are no longer used for users; they may remain for admin alerts.
- Memory stays flat as users are added, which the 256 MB limit of the `notify` container requires. Discord features that need a gateway connection are not used.
- A revoked or invalid token marks the channel `unhealthy`, creates an action item and keeps every message in the in-app conversation.
- The contract changes this needs (credential input schemas, the link state) are made under this ADR.
