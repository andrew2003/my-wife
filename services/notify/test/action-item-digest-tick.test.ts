import { describe, expect, it } from "vitest";
import {
  createActionItemService,
  InMemoryActionItemStore,
} from "../src/action-items/action-item-service";
import { createActionItemDigestTick } from "../src/action-items/digest-tick";
import type { ActionItemReport } from "@my-wife/contracts";

// 08:00 in Asia/Ho_Chi_Minh: the morning digest (07:00 by default) is due, the evening one not.
const MORNING = "2026-11-02T01:00:00.000Z";
// 05:00 local: nothing is due.
const NIGHT = "2026-11-01T22:00:00.000Z";

const item = (ref: string): ActionItemReport => ({
  kind: "penalty_due",
  ownerService: "rules",
  ref,
  title: { key: "rules.action.penalty_due_undated", params: { amountVnd: 1 } },
  dueAt: null,
  link: "/penalties",
});

const never = () => new Promise<never>(() => {});

function setup(
  options: {
    at?: string;
    active?: () => Promise<string[]>;
    send?: (userId: string) => Promise<void>;
  } = {},
) {
  const sent: { userId: string; refs: string[] }[] = [];
  const refreshed: string[] = [];
  const errors: string[] = [];
  let retries = 0;
  const now = () => new Date(options.at ?? MORNING);
  const store = new InMemoryActionItemStore();
  const actionItems = createActionItemService({
    store,
    now,
    settings: { get: async () => ({ timeZone: "Asia/Ho_Chi_Minh" }) },
    sendDigest: async (userId, items) => {
      await options.send?.(userId);
      sent.push({ userId, refs: items.map((i) => i.ref) });
    },
  });
  /** What each user's refresh does; by default one open penalty. */
  const sources = new Map<string, () => Promise<void>>();
  const tick = createActionItemDigestTick({
    now,
    actionItems,
    settings: { get: async () => ({ timeZone: "Asia/Ho_Chi_Minh" }) },
    activeUserIds: options.active ?? (async () => ["u1", "u2"]),
    refresh: async (userId) => {
      refreshed.push(userId);
      const source = sources.get(userId);
      if (source) return source();
      await actionItems.sync(userId, "rules", [item(`p-${userId}`)]);
    },
    collectionDeadlineMs: 20,
    runNoticeRetries: async () => void (retries += 1),
    log: { error: (_details, message) => void errors.push(message) },
  });
  return { tick, actionItems, sources, sent, refreshed, errors, retries: () => retries };
}

describe("action item digest tick", () => {
  it("collects and digests an active user who has no item rows yet", async () => {
    const { tick, sent } = setup({ active: async () => ["u1"] });
    await tick.run();
    expect(sent).toEqual([{ userId: "u1", refs: ["p-u1"] }]);
  });

  it("collects only when a digest is due", async () => {
    const night = setup({ at: NIGHT });
    await night.tick.run();
    expect(night.refreshed).toEqual([]);
    const morning = setup();
    await morning.tick.run();
    await morning.tick.run();
    expect(morning.refreshed.sort()).toEqual(["u1", "u2"]);
  });

  it("still digests the stored items when identity cannot list the users", async () => {
    const t = setup({
      active: async () => {
        throw new Error("identity down");
      },
    });
    await t.actionItems.sync("u1", "rules", [item("a")]);
    await t.tick.run();
    expect(t.sent).toEqual([{ userId: "u1", refs: ["p-u1"] }]);
    expect(t.errors).toHaveLength(1);
    expect(t.retries()).toBe(1);
  });

  it("does not let one user's failure block the others", async () => {
    const t = setup();
    t.sources.set("u1", async () => {
      throw new Error("boom");
    });
    await t.tick.run();
    expect(t.sent).toEqual([{ userId: "u2", refs: ["p-u2"] }]);
  });

  it("does not wait for a hanging source: others are sent and stored items too", async () => {
    const t = setup();
    await t.actionItems.sync("u1", "rules", [item("stored")]);
    t.sources.set("u1", never);
    await t.tick.run();
    expect(t.sent.map((s) => s.refs).sort()).toEqual([["p-u2"], ["stored"]]);
    expect(t.retries()).toBe(1);
  });

  it("runs the notice retries while a digest is still being sent", async () => {
    const t = setup({ send: never });
    void t.tick.run();
    await new Promise((r) => setTimeout(r, 50));
    expect(t.retries()).toBe(1);
  });

  it("does not repeat a digested item after another collection", async () => {
    const t = setup({ active: async () => ["u1"] });
    await t.tick.run();
    await t.actionItems.sync("u1", "rules", [item("p-u1")]);
    expect(await t.actionItems.runDigest("u1")).toBe(0);
    expect(t.sent).toHaveLength(1);
  });
});

describe("sync while a digest is being sent", () => {
  function held() {
    let release = () => {};
    let started = () => {};
    const sending = new Promise<void>((r) => (started = r));
    const gate = new Promise<void>((r) => (release = r));
    const t = setup({
      send: async () => {
        started();
        await gate;
      },
    });
    return { ...t, sending, release: () => release() };
  }

  it("keeps the item marked as messaged", async () => {
    const t = held();
    await t.actionItems.sync("u1", "rules", [item("a")]);
    const digest = t.actionItems.runDigest("u1");
    await t.sending;
    await t.actionItems.sync("u1", "rules", [item("a")]);
    t.release();
    await digest;
    const view = await t.actionItems.view("u1");
    expect(view.items[0]).toMatchObject({ messagedAt: MORNING, inNextDigest: false });
  });

  it("does not bring back an item resolved meanwhile", async () => {
    const t = held();
    await t.actionItems.sync("u1", "rules", [item("a")]);
    const digest = t.actionItems.runDigest("u1");
    await t.sending;
    await t.actionItems.sync("u1", "rules", []);
    t.release();
    await digest;
    expect(await t.actionItems.list("u1")).toEqual([]);
  });

  it("loses no message mark to a sync running at the same moment", async () => {
    const t = setup();
    await t.actionItems.sync("u1", "rules", [item("a")]);
    await Promise.all([
      t.actionItems.sync("u1", "rules", [item("a")]),
      t.actionItems.markMessaged("u1", { ownerService: "rules", kind: "penalty_due", ref: "a" }),
    ]);
    expect((await t.actionItems.view("u1")).items[0]?.messagedAt).toBe(MORNING);
  });
});
