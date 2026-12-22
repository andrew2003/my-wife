import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { createDb } from "@my-wife/service-kit";
import { createActionItemService } from "../src/action-items/action-item-service";
import { createDrizzleActionItemStore } from "../src/action-items/drizzle-action-item-store";
import { migrate } from "../src/migrate";

const url = process.env.DATABASE_URL;

describe.skipIf(!url)("action item store (PostgreSQL)", () => {
  beforeAll(async () => {
    const handle = createDb(url!);
    await migrate(handle.db);
    await handle.db.execute(sql.raw("DELETE FROM notify.action_item"));
    await handle.close();
  });
  afterAll(async () => {});

  it("keeps messaged and resolved facts across a restart", async () => {
    const now = new Date("2026-11-02T01:00:00Z");
    const start = () => {
      const handle = createDb(url!);
      const service = createActionItemService({
        now: () => now,
        settings: { get: async () => ({}) },
        sendDigest: async () => {},
        store: createDrizzleActionItemStore(handle.db),
      });
      return { handle, service };
    };
    const make = (ref: string) => ({
      kind: "penalty_due" as const,
      ownerService: "rules" as const,
      ref,
      title: { key: "todo.penalty_due", params: {} },
      dueAt: null,
      link: "/penalties",
    });
    const first = start();
    await first.service.sync("db-u1", "rules", [make("a"), make("b")]);
    await first.service.markMessaged("db-u1", {
      ownerService: "rules",
      kind: "penalty_due",
      ref: "a",
    });
    await first.service.sync("db-u1", "rules", [make("a")]);
    await first.handle.close();

    const second = start();
    const view = await second.service.view("db-u1");
    expect(view.doneTodayCount).toBe(1);
    expect(view.items.map((i) => [i.ref, i.messagedAt])).toEqual([["a", now.toISOString()]]);
    expect(view.nextDigest).toBeNull();
    await second.handle.close();
  });

  it("keeps the digest time across a restart", async () => {
    const now = new Date("2026-11-02T01:00:00Z");
    const start = () => {
      const handle = createDb(url!);
      const service = createActionItemService({
        now: () => now,
        settings: { get: async () => ({}) },
        sendDigest: async () => {},
        store: createDrizzleActionItemStore(handle.db),
      });
      return { handle, service };
    };
    const first = start();
    await first.service.sync("db-u2", "rules", [
      {
        kind: "penalty_due",
        ownerService: "rules",
        ref: "a",
        title: { key: "todo.penalty_due", params: {} },
        dueAt: null,
        link: "/penalties",
      },
    ]);
    await first.service.runDigest("db-u2");
    await first.handle.close();

    const second = start();
    const view = await second.service.view("db-u2");
    expect(view.items.map((i) => [i.ref, i.messagedAt])).toEqual([["a", now.toISOString()]]);
    await second.handle.close();
  });
});
