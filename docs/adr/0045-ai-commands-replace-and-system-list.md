# ADR 0045: replace route, system command list and command route schemas

Status: accepted (2026-12-16). Implements issue #797 (gaps B-34, B-39, B-40 and G-C1 for the command routes in `docs/web-data-map.md`).

## Context

The settings screen edits and switches own commands on and off, and lists the system commands with their groups. `ai` only had create, try, delete and list, kept own commands in memory, and the command routes had no response or error schemas.

## Decision

Add to `packages/contracts/src/commands/entities.ts`:

- `ReplaceCustomCommandRequestSchema` (the body of `PUT /commands/custom/:name`, equal to `CustomCommandInputSchema`; the body name may differ from the path name, which renames).
- `CustomCommandMutationResponseSchema` (`{ ok: true, data: {} }`) for POST, PUT, DELETE and try.
- `CommandRouteErrorSchema` and `CommandRouteErrorResponseSchema` (`{ ok: false, error }`; the codes of the registry plus `invalid_request` and `not_found`).
- `SystemCommandGroupSchema` (`control`, `capture`, `summary`, `mood`, `rules`), `SystemCommandSchema` and `ListSystemCommandsResponseSchema` for `GET /commands/system`.

`ai` stores own commands and built-in overrides in the existing settings keys `commands.custom` and `commands.overrides` through identity (`PUT /settings`), so they survive a restart. The settings registry is unchanged.

## Consequences

- Additive for contracts; no existing schema changes.
- A replace writes one key in one call, so an edit or a switch is atomic.
- The groups of system commands are decided by `ai` (the order of the shipped table).
- Concurrent `PUT`s on the same user: last write wins (each is a read, then one write of the whole list).
