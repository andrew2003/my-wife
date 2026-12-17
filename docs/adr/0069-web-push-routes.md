# ADR 0069: Web push routes and stored subscriptions

Status: accepted (2026-12-17). MW-364 (#921).

## Decision

- Contracts (`packages/contracts/src/notify/api.ts`) add `PushPublicKeyResponseSchema` (`{ publicKey }`) and `PushSubscriptionResponseSchema` (`{ id }`). The request schema is unchanged.
- `GET /push/public-key`, `POST /push/subscriptions` and `DELETE /push/subscriptions` are behind a session; the gateway already forwards `/api/push*` to `notify`.
- `notify` reads `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` and `VAPID_SUBJECT` (empty: `mailto:ADMIN_EMAIL`). Push is on only when the two keys form a P-256 pair, a subject exists and `SECRETS_MASTER_KEY` is set. Otherwise the three routes answer 503 `notify.push_unavailable` and the service runs as before.
- Subscriptions are stored in `notify.push_subscription` with row-level security: endpoint and keys sealed, a keyed hash of the endpoint unique per user. Posting a known endpoint again keeps its id and replaces the sealed value.

## Consequences

- The private key is served by no route and written to no log; the pair check keeps a private key pasted into the public variable from being served.
- Rotating `SECRETS_MASTER_KEY` or the VAPID pair requires browsers to subscribe again.
- A browser shared by two accounts keeps one row per account. Push bodies are empty, so no content crosses accounts.
- The dev runner keeps subscriptions in memory, like its chat bots.
