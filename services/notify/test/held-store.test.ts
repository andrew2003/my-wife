import { beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import type { OutboundMessage } from "@my-wife/contracts";
import { createDb } from "@my-wife/service-kit";
import { migrate } from "../src/migrate";
import { createDrizzleHeldStore } from "../src/reminders/drizzle-held-store";

const url = process.env.DATABASE_URL;

describe.skipIf(!url)("held message store (PostgreSQL)", () => {
  beforeAll(async () => {
    const handle = createDb(url!);
    await migrate(handle.db);
    await handle.db.execute(sql.raw("DELETE FROM notify.held_message"));
    await handle.close();
  });

  it("keeps held messages across a restart, each user's apart", async () => {
    const message: OutboundMessage = {
      id: "m1",
      class: "timed",
      message: { key: "routine.late_night_reminder", params: {} },
      locale: "en",
      sourceService: "schedule",
      isWakeUp: false,
      createdAt: "2026-11-23T16:10:00.000Z",
    };
    const held = { message, since: message.createdAt };
    const first = createDb(url!);
    const before = createDrizzleHeldStore(first.db);
    await before.add("held-u1", held);
    await before.add("held-u1", { ...held, since: "2026-11-23T17:00:00.000Z" });
    await before.add("held-u2", held);
    await first.close();

    const second = createDb(url!);
    const store = createDrizzleHeldStore(second.db);
    expect((await store.userIds()).sort()).toEqual(["held-u1", "held-u2"]);
    expect(await store.list("held-u1")).toEqual([held]);
    await store.defer("held-u1", ["m1"], "2026-11-24T00:00:00.000Z");
    expect((await store.list("held-u1"))[0]?.since).toBe("2026-11-24T00:00:00.000Z");
    await store.remove("held-u1", ["m1"]);
    expect(await store.list("held-u1")).toEqual([]);
    expect(await store.list("held-u2")).toEqual([held]);
    await second.close();
  });
});
