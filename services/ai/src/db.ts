import { sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";

export type Tx = Parameters<Parameters<NodePgDatabase["transaction"]>[0]>[0];

/**
 * Runs `fn` as the non-bypassing `ai_app` role with one transaction-local setting, which the
 * row-level security policies read (spec 40 section 5).
 */
export function asAiApp<T>(
  db: NodePgDatabase,
  setting: "app.user_id" | "app.summary_sweep",
  value: string,
  fn: (tx: Tx) => Promise<T>,
): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.execute(sql.raw("SET LOCAL ROLE ai_app"));
    await tx.execute(sql`SELECT set_config(${setting}, ${value}, true)`);
    return fn(tx);
  });
}
