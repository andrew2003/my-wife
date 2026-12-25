# ADR 0163: the evidence file size setting has an upper bound of 10 MB

Status: accepted (2026-12-25). #1522.

## Context

`evidence.max_file_mb` had no upper bound. `ai` reads at most 10 MiB per file (a transport limit that keeps its container within memory), so with a larger value the web said "at most N MB" while a file over 10 MB was refused.

## Decision

- The registry schema of `evidence.max_file_mb` is `1..10`. The default stays 10.
- `identity` refuses a higher value on write. Its settings read does not return a higher value stored earlier, but the registry default, which is 10.
- `rules` treats a higher value as invalid too and applies the registry default.

## Consequences

- The limit shown from the setting is the limit enforced per file, also for a value stored before this change. `apps/web` is unchanged because it takes the number from the settings read.
- The higher value stays in storage until the admin writes a lower one; writing 10 changes nothing, as 10 is already in force. Raising the bound later would bring an old stored value back into force.
- A larger limit needs `ai` to take larger files first; raise both together.
- The bound is per file. The total body of one answer is still capped separately (48 MiB).
