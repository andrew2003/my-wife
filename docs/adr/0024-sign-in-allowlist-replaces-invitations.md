# ADR 0024: Sign-in allowlist replaces invitations and magic links

Status: accepted (2026-12-15). Follows the owner decision "Google with a Gmail address is the only sign-in method; the admin keeps an allowlist" (`docs/spec/00-final-decisions.md`, `docs/decisions.md` 2026-12-15).

## Spec rule that changed

`docs/spec/40-identity-onboarding.md` section 1 (sign-in and the allowlist) and `docs/spec/50-admin.md` section 2 (allowlist function): the verified Google address is compared with the allowlist whatever its domain; an unlisted address is refused with no account; `identity.max_users` caps the number of allowlist entries; removing an address suspends its account, adding it again restores it. This replaces the invitation and magic-link rules (invitation links, `identity.invitation_ttl_days`, `identity.magic_link_ttl_minutes`, `identity.login_method`).

## Contract changes (`packages/contracts`)

- `AccountStateSchema`: `invited` is replaced by `allowed` and `onboarding` (state machine in spec 40).
- Removed: `LoginMethodSchema`, `InvitationSchema`, `AcceptInvitationRequestSchema`, `AcceptInvitationResponseSchema`, `CreateInvitationRequestSchema`, `CreateInvitationResponseSchema`.
- Added: `AllowlistEntrySchema`, `AddAllowlistEntryRequestSchema`, `AddAllowlistEntryResponseSchema`, `ListAllowlistResponseSchema`, `RemoveAllowlistEntryResponseSchema`.
- Events: `user.invited` is replaced by `user.allowed` (empty payload, sent when a listed address signs in for the first time and its account is created); `invitation.created` and `invitation.revoked` are replaced by `allowlist.added` and `allowlist.removed` (payload: the address, admin-only audience).
- Settings: removed `identity.login_method`, `identity.invitation_ttl_days`, `identity.magic_link_ttl_minutes` (spec 02 already dropped them).

## Service changes (`services/identity`)

- Routes removed: `POST /invitations`, `POST /invitations/accept`, `GET /admin/invitations`, `POST /admin/invitations/:id/revoke`, `POST /auth/magic-link`, `POST /auth/magic-link/verify`.
- Routes added (admin): `GET /admin/allowlist`, `POST /admin/allowlist`, `DELETE /admin/allowlist/:email`.
- Migration `0004_allowlist.sql` drops `invitations` and `login_tokens`, adds `allowlist`, replaces the `user_state` enum and adds `users.allowed_event_at`. Existing accounts are copied into the allowlist so nobody loses access.
- `user.activated` is sent when an account becomes `active`, not at sign-in; the transition at the end of first-time setup is a separate issue.

## Consequences

- `apps/web` admin screen, the gateway public route `POST /api/invitations/accept`, the dev-runner probe list and the `LOGIN_METHOD` config still mention the old routes until their own issues land; they keep compiling.
