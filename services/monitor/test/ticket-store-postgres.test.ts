import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { createDb } from "@my-wife/service-kit";
import { createDrizzleTicketBackend } from "../src/drizzle-tickets";
import { migrate } from "../src/migrate";
import type { StoredTicket } from "../src/ticket-store";

const url = process.env.DATABASE_URL;

// Runs against the shared stack with a per-branch database; skipped only without DATABASE_URL.
describe.skipIf(!url)("reason tickets (PostgreSQL)", () => {
  const userId = `u-${Date.now()}`;
  let handle: ReturnType<typeof createDb>;

  beforeAll(async () => {
    handle = createDb(url!);
    await migrate(handle.db);
  });
  afterAll(async () => {
    await handle.db.execute(sql`DELETE FROM "monitor"."reason_ticket" WHERE "user_id" = ${userId}`);
    await handle.close();
  });

  const mine = async () =>
    (await createDrizzleTicketBackend(handle.db).load()).filter((r) => r.ticket.userId === userId);

  it("keeps a ticket with its urgent message, updates it and deletes it", async () => {
    const opened: StoredTicket = {
      signalRef: `late_start-${userId}`,
      rev: 1,
      ticket: {
        id: `t-${userId}`,
        userId,
        sessionId: "b1",
        signal: "late_start",
        signalRef: `late_start-${userId}`,
        state: "open",
        occurredAt: "2026-12-24T02:00:00.000Z",
        createdAt: "2026-12-24T02:11:00.000Z",
      },
    };
    const backend = createDrizzleTicketBackend(handle.db);
    await backend.save(opened);
    expect(await mine()).toEqual([opened]);
    const sent: StoredTicket = {
      ...opened,
      rev: 2,
      urgent: {
        id: "m1",
        userId,
        ticketId: opened.ticket.id,
        class: "urgent",
        message: { key: "monitor.urgent.late_start", params: { minutes: 10 } },
        locale: "vi",
        sourceService: "monitor",
        isWakeUp: false,
        createdAt: "2026-12-24T02:11:00.000Z",
        delivered: true,
        sentAt: "2026-12-24T02:11:05.000Z",
      },
    };
    await backend.save(sent);
    expect(await mine()).toEqual([sent]);
    await backend.delete(opened.signalRef);
    expect(await mine()).toEqual([]);
  });
});
