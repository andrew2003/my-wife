import { drizzle } from "drizzle-orm/node-postgres";
import { pgSchema } from "drizzle-orm/pg-core";
import pg from "pg";
import { pino } from "pino";

/** Each service reads and writes only its own schema (ADR 0004). */
export function serviceSchema(name: string) {
  return pgSchema(name);
}

/** Only the error code: a message of the driver may carry connection details. */
export type ConnectionErrorLog = (entry: { code: string }) => void;

const logger = pino({ base: { service: "db" } });
const logConnectionError: ConnectionErrorLog = (entry) =>
  logger.warn(entry, "database connection lost");

/** Lazy pool: nothing connects until the first query. */
export function createDb(databaseUrl: string, onError: ConnectionErrorLog = logConnectionError) {
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 4 });
  const lost = (err: unknown) => onError({ code: (err as { code?: string }).code ?? "unknown" });
  // An 'error' event with no listener ends the process, e.g. when PostgreSQL restarts. The pool
  // reports idle connections; a connection in use reports on itself.
  pool.on("error", lost);
  pool.on("connect", (client) => client.on("error", () => {}));
  return { db: drizzle(pool), close: () => pool.end() };
}
