/**
 * Transactions of the `rules` service: every statement runs as the non-bypassing `rules_app`
 * role scoped to one user (spec 40 section 5); only the jobs read across users.
 */
import { sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";

export type Tx = Parameters<Parameters<NodePgDatabase["transaction"]>[0]>[0];

export function createScope(db: NodePgDatabase) {
  const run = <T>(setting: string, value: string, fn: (tx: Tx) => Promise<T>) =>
    db.transaction(async (tx) => {
      await tx.execute(sql.raw("SET LOCAL ROLE rules_app"));
      await tx.execute(sql`SELECT set_config(${setting}, ${value}, true)`);
      return fn(tx);
    });
  return {
    asUser: <T>(userId: string, fn: (tx: Tx) => Promise<T>) => run("app.user_id", userId, fn),
    /** Cross-user reads of a job; the policies of each table decide what it may see. */
    asJob: <T>(job: "faults" | "rules", fn: (tx: Tx) => Promise<T>) => run("app.job", job, fn),
  };
}
