# ADR 0044: Google sign-in flow and error codes

Status: accepted (2026-12-16). Implements issue #790 (gap B-02 in `docs/web-data-map.md`, section "Sign-in (/login)"). Builds on ADR 0024 (allowlist) and ADR 0041 (route-contract test). Supersedes issue #207.

## Context

The web links `GET /api/auth/google`, but identity has only `POST /auth/google`, its Google verifier is never wired, the gateway puts every path behind a session, and nothing sets `mw_session` outside the dev-only demo login. The sign-in error codes were free strings inside `ApiErrorSchema.code`.

## Decision

Routes (public: they are the only `/api` paths that need no session; each is added to `PUBLIC_ROUTES` and to the data map and `WEB_ROUTES`):

- `GET /api/auth/google`: starts sign-in. Creates `state`, `nonce` and a PKCE verifier, and redirects to Google.
- `GET /api/auth/google/callback`: finishes sign-in. Query is `GoogleCallbackQuerySchema` (`code`, `state`, optional `error`).

Flow rules:

- Scope is `openid email` only.
- State, nonce and PKCE (S256) are all required. A `mw_oauth` cookie (httpOnly, SameSite=Lax, about 10 minutes) binds the state to the browser; the callback rejects a missing or different state.
- On success identity checks the allowlist (ADR 0024) and sets `mw_session`: HttpOnly, SameSite=Lax, Secure in production, Max-Age from `identity.session_ttl_days`. The cookie is cleared of `mw_oauth` at the same time.
- Redirects: `/` for an `active` account, `/onboarding` for `onboarding`, `/login?error=<code>` on any failure.
- The session token never appears in a URL, a browser-visible body or a log. Nor do the Google code, the client secret or ID tokens.
- Config: `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `WEB_URL`. Secrets are never logged and never sent to the browser.
- A fake provider (`GOOGLE_SIGN_IN=fake`) serves the demo and end-to-end tests. It refuses to start when `NODE_ENV=production`.

Contracts (`packages/contracts/src/identity/api.ts`):

- `SignInErrorCodeSchema`: `identity.not_allowed`, `identity.account_unavailable` (suspended, closing or closed account), `identity.sign_in_cancelled` (Google `error` such as `access_denied`), `identity.sign_in_failed` (anything else, including a bad state or a service failure).
- `GoogleCallbackQuerySchema`: `state` required, and at least one of `code` or `error`.

## Consequences

- Closing gap B-02 removes its lines from `KNOWN_GAPS` in the route-contract test (ADR 0041).
- The old `POST /auth/google` and issue #207 are superseded by this flow.
- Additive for contracts; the web maps each code to a locale key.
