import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";

const MIGRATIONS_DIR = fileURLToPath(new URL("../drizzle", import.meta.url));

/**
 * Applies this service's `drizzle/*.sql` in name order, each once, inside a transaction.
 * Applied files are recorded in ai.schema_migrations. Returns the names applied now.
 */
export async function migrate(db: NodePgDatabase, dir = MIGRATIONS_DIR): Promise<string[]> {
  // Two starts at once (a redeploy, parallel tests) take turns, so each file runs once.
  const lock = sql`SELECT pg_advisory_xact_lock(hashtext('ai.schema_migrations'))`;
  await db.transaction(async (tx) => {
    await tx.execute(lock);
    await tx.execute(sql.raw('CREATE SCHEMA IF NOT EXISTS "ai"'));
    await tx.execute(
      sql.raw('CREATE TABLE IF NOT EXISTS "ai"."schema_migrations" ("name" text PRIMARY KEY)'),
    );
  });
  const done = new Set(
    (
      await db.execute<{ name: string }>(sql.raw('SELECT "name" FROM "ai"."schema_migrations"'))
    ).rows.map((r) => r.name),
  );
  const files = (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort();
  const applied: string[] = [];
  for (const file of files) {
    if (done.has(file)) continue;
    const text = await readFile(join(dir, file), "utf8");
    const ran = await db.transaction(async (tx) => {
      await tx.execute(lock);
      const already = await tx.execute(
        sql`SELECT 1 FROM "ai"."schema_migrations" WHERE "name" = ${file}`,
      );
      if (already.rows.length > 0) return false;
      await tx.execute(sql.raw(text));
      await tx.execute(sql`INSERT INTO "ai"."schema_migrations" ("name") VALUES (${file})`);
      return true;
    });
    if (ran) applied.push(file);
  }
  return applied;
}
