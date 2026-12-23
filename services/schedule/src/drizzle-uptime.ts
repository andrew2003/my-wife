/** PostgreSQL heartbeat and outages of the service. They hold no user data. */
import { asc, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { integer, timestamp } from "drizzle-orm/pg-core";
import { serviceSchema } from "@my-wife/service-kit";
import type { UptimeBackend } from "./uptime";

const schedule = serviceSchema("schedule");
const heartbeat = schedule.table("service_heartbeat", {
  id: integer("id").primaryKey(),
  aliveAt: timestamp("alive_at", { withTimezone: true }).notNull(),
});
const outage = schedule.table("service_outage", {
  fromAt: timestamp("from_at", { withTimezone: true }).primaryKey(),
  toAt: timestamp("to_at", { withTimezone: true }).notNull(),
});

export function createDrizzleUptimeBackend(db: NodePgDatabase): UptimeBackend {
  return {
    async lastAlive() {
      const [row] = await db.select().from(heartbeat);
      return row?.aliveAt;
    },
    async beat(at) {
      await db
        .insert(heartbeat)
        .values({ id: 1, aliveAt: at })
        .onConflictDoUpdate({ target: heartbeat.id, set: { aliveAt: at } });
    },
    async addOutage({ from, to }) {
      await db
        .insert(outage)
        .values({ fromAt: from, toAt: to })
        .onConflictDoUpdate({
          target: outage.fromAt,
          set: { toAt: sql`GREATEST(${outage.toAt}, excluded.to_at)` },
        });
    },
    async outages() {
      const rows = await db.select().from(outage).orderBy(asc(outage.fromAt));
      return rows.map((r) => ({ from: r.fromAt, to: r.toAt }));
    },
  };
}
