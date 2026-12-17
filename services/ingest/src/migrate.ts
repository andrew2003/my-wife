import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";

const MIGRATIONS_DIR = fileURLToPath(new URL("../migrations", import.meta.url));

/**
 * Applies this service's `migrations/*.sql` in name order, each once. All of it runs in one
 * transaction under an advisory lock, so two starting processes cannot apply a file twice.
 * Applied files are recorded in ingest.schema_migrations. Returns the names applied now.
 */
export async function migrate(db: NodePgDatabase, dir = MIGRATIONS_DIR): Promise<string[]> {
  return db.transaction(async (tx) => {
    await tx.execute(sql.raw("SELECT pg_advisory_xact_lock(hashtext('ingest.migrate'))"));
    await tx.execute(sql.raw('CREATE SCHEMA IF NOT EXISTS "ingest"'));
    await tx.execute(
      sql.raw('CREATE TABLE IF NOT EXISTS "ingest"."schema_migrations" ("name" text PRIMARY KEY)'),
    );
    const done = new Set(
      (
        await tx.execute<{ name: string }>(
          sql.raw('SELECT "name" FROM "ingest"."schema_migrations"'),
        )
      ).rows.map((r) => r.name),
    );
    const files = (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort();
    const applied: string[] = [];
    for (const file of files) {
      if (done.has(file)) continue;
      await tx.execute(sql.raw(await readFile(join(dir, file), "utf8")));
      await tx.execute(sql`INSERT INTO "ingest"."schema_migrations" ("name") VALUES (${file})`);
      applied.push(file);
    }
    return applied;
  });
}
