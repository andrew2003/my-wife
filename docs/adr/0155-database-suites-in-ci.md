# ADR 0155: CI runs the database suites against PostgreSQL

Status: proposed (2026-12-24). MW-723, #1668. The workflow change waits for the lead, who alone may edit CI workflows.

## Context

The services have test suites that need PostgreSQL and are skipped without `DATABASE_URL`. CI has no database, so all of them are skipped there. Three `rules` tests went stale with #1617 and #1626 and nothing reported it.

## Decision

- The `test` job of the CI workflow starts one PostgreSQL service container (`pgvector/pgvector:pg17`, 512 MB, as in the shared stack) and applies `infra/postgres/init.sql` to it.
- The job tests in two steps: apps and packages as before, then `services/*` with `DATABASE_URL` set. Both keep `turbo --concurrency=2`.
- The services step runs with `--env-mode=loose`, because Turborepo hides undeclared variables from tasks.
- The services step runs one test file at a time (`--no-file-parallelism`). Test files of one service share its schema: two `identity` files drop it (MW-698), and not every migrator takes a lock. Services still run two at a time, each in its own schema.

## Consequences

- A new service is covered by the `./services/*` filter without a workflow change.
- A database suite outside `services/` would be skipped in CI until it is added to the services step.
- The services step is slower than a parallel run.
- Suites that need NATS are still skipped in CI.
