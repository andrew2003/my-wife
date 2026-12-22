import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { ActionItemsResponseSchema, type ActionItemReport } from "@my-wife/contracts";
import { createApp } from "../src/app";
import {
  createActionItemService,
  InMemoryActionItemStore,
  type ActionItemStore,
} from "../src/action-items/action-item-service";

const USER = "u1";
const TZ = "Asia/Ho_Chi_Minh";

function item(ref: string, over: Partial<ActionItemReport> = {}): ActionItemReport {
  return {
    kind: "penalty_due",
    ownerService: "rules",
    ref,
    title: { key: "todo.penalty_due", params: {} },
    dueAt: null,
    link: "/penalties",
    ...over,
  };
}

function setup(store: ActionItemStore = new InMemoryActionItemStore(), timeZone: string = TZ) {
  let now = new Date("2026-11-02T01:00:00Z"); // 08:00 local
  const service = createActionItemService({
    now: () => now,
    settings: { get: async () => ({ timeZone, dueReminderHours: 24 }) },
    sendDigest: async () => {},
    store,
  });
  return { service, store, setNow: (d: string) => (now = new Date(d)) };
}

describe("action item view", () => {
  it("has no messaged time and counts every unmentioned item for the next digest", async () => {
    const { service } = setup();
    await service.sync(USER, "rules", [item("a"), item("b")]);
    const view = await service.view(USER);
    expect(view.items.map((i) => [i.ref, i.messagedAt, i.inNextDigest])).toEqual([
      ["a", null, true],
      ["b", null, true],
    ]);
    expect(view.nextDigest).toEqual({
      itemCount: 2,
      message: { key: "notify.todo_digest", params: { count: 2 } },
    });
    expect(view.doneTodayCount).toBe(0);
  });

  it("returns a null next digest when nothing would be sent", async () => {
    const { service } = setup();
    expect((await service.view(USER)).nextDigest).toBeNull();
    await service.sync(USER, "rules", [item("a")]);
    await service.runDigest(USER);
    const view = await service.view(USER);
    expect(view.items[0]?.inNextDigest).toBe(false);
    expect(view.nextDigest).toBeNull();
  });

  it("records the time of a separate message and does not repeat the item", async () => {
    const { service, setNow } = setup();
    await service.sync(USER, "rules", [item("a"), item("b")]);
    setNow("2026-11-02T01:05:00Z");
    expect(
      await service.markMessaged(USER, { ownerService: "rules", kind: "penalty_due", ref: "a" }),
    ).toBe(true);
    const view = await service.view(USER);
    const a = view.items.find((i) => i.ref === "a");
    expect(a?.messagedAt).toBe("2026-11-02T01:05:00.000Z");
    expect(a?.inNextDigest).toBe(false);
    expect(view.nextDigest?.itemCount).toBe(1);
    expect(
      await service.markMessaged(USER, { ownerService: "rules", kind: "penalty_due", ref: "zzz" }),
    ).toBe(false);
  });

  it("puts a messaged item back into the digest once its due time is within the reminder hours", async () => {
    const { service, setNow } = setup();
    await service.sync(USER, "rules", [item("a", { dueAt: "2026-11-04T00:00:00.000Z" })]);
    await service.markMessaged(USER, { ownerService: "rules", kind: "penalty_due", ref: "a" });
    expect((await service.view(USER)).items[0]?.inNextDigest).toBe(false);
    setNow("2026-11-03T02:00:00Z"); // 22 hours before the due time
    const view = await service.view(USER);
    expect(view.items[0]?.inNextDigest).toBe(true);
    expect(view.nextDigest?.itemCount).toBe(1);
    await service.runDigest(USER);
    expect((await service.view(USER)).items[0]?.inNextDigest).toBe(false);
  });
});

describe("messaged by a digest", () => {
  const times = async (service: ReturnType<typeof setup>["service"]) =>
    (await service.view(USER)).items.map((i) => [i.ref, i.messagedAt]);

  it("returns the digest time for its items and null for one not yet messaged", async () => {
    const { service, setNow } = setup();
    await service.sync(USER, "rules", [item("a"), item("b")]);
    setNow("2026-11-02T01:05:00Z");
    await service.runDigest(USER);
    setNow("2026-11-02T02:00:00Z");
    await service.sync(USER, "rules", [item("a"), item("b"), item("c")]);
    expect(await times(service)).toEqual([
      ["a", "2026-11-02T01:05:00.000Z"],
      ["b", "2026-11-02T01:05:00.000Z"],
      ["c", null],
    ]);
  });

  it("keeps the time of an item a later digest does not mention again", async () => {
    const { service, setNow } = setup();
    await service.sync(USER, "rules", [item("a")]);
    await service.runDigest(USER);
    setNow("2026-11-02T13:00:00Z");
    await service.sync(USER, "rules", [item("a"), item("b")]);
    await service.runDigest(USER);
    expect(await times(service)).toEqual([
      ["a", "2026-11-02T01:00:00.000Z"],
      ["b", "2026-11-02T13:00:00.000Z"],
    ]);
  });

  it("moves the time to the digest that reminds of the due time", async () => {
    const { service, setNow } = setup();
    await service.sync(USER, "rules", [item("a", { dueAt: "2026-11-04T00:00:00.000Z" })]);
    await service.runDigest(USER);
    setNow("2026-11-03T02:00:00Z");
    await service.runDigest(USER);
    expect(await times(service)).toEqual([["a", "2026-11-03T02:00:00.000Z"]]);
  });

  it("leaves the time null when the digest could not be sent", async () => {
    const service = createActionItemService({
      now: () => new Date("2026-11-02T01:00:00Z"),
      settings: { get: async () => ({}) },
      sendDigest: async () => {
        throw new Error("send failed");
      },
    });
    await service.sync(USER, "rules", [item("a")]);
    await expect(service.runDigest(USER)).rejects.toThrow("send failed");
    expect((await service.view(USER)).items[0]).toMatchObject({
      messagedAt: null,
      inNextDigest: true,
    });
  });

  it("keeps the time when a new service starts over the same store", async () => {
    const first = setup();
    await first.service.sync(USER, "rules", [item("a")]);
    await first.service.runDigest(USER);
    const second = setup(first.store);
    expect(await times(second.service)).toEqual([["a", "2026-11-02T01:00:00.000Z"]]);
  });
});

describe("done today", () => {
  it("counts items resolved since local midnight and keeps them out of the list", async () => {
    const { service, setNow } = setup();
    await service.sync(USER, "rules", [item("a"), item("b")]);
    setNow("2026-11-02T03:00:00Z");
    await service.sync(USER, "rules", [item("b")]);
    const view = await service.view(USER);
    expect(view.items.map((i) => i.ref)).toEqual(["b"]);
    expect(view.doneTodayCount).toBe(1);
  });

  it.each([
    // [resolved at (UTC), read at (UTC), expected count]; local zone is UTC+7
    ["2026-11-02T16:59:00Z", "2026-11-02T17:01:00Z", 0], // before local midnight, read after it
    ["2026-11-02T17:01:00Z", "2026-11-03T05:00:00Z", 1], // just after local midnight
    ["2026-11-02T01:00:00Z", "2026-11-02T16:59:00Z", 1], // same local day
  ])("resolved %s read %s counts %i", async (resolvedAt, readAt, expected) => {
    const { service, setNow } = setup();
    setNow("2026-11-02T00:00:00Z");
    await service.sync(USER, "rules", [item("a")]);
    setNow(resolvedAt);
    await service.sync(USER, "rules", []);
    setNow(readAt);
    expect((await service.view(USER)).doneTodayCount).toBe(expected);
  });

  it("treats a returning item as new and no longer done", async () => {
    const { service, setNow } = setup();
    await service.sync(USER, "rules", [item("a")]);
    await service.markMessaged(USER, { ownerService: "rules", kind: "penalty_due", ref: "a" });
    await service.sync(USER, "rules", []);
    setNow("2026-11-02T02:00:00Z");
    await service.sync(USER, "rules", [item("a")]);
    const view = await service.view(USER);
    expect(view.doneTodayCount).toBe(0);
    expect(view.items[0]?.messagedAt).toBeNull();
    expect(view.items[0]?.inNextDigest).toBe(true);
  });
});

describe("persistence", () => {
  it("keeps the facts when a new service starts over the same store", async () => {
    const first = setup();
    await first.service.sync(USER, "rules", [item("a"), item("b")]);
    await first.service.markMessaged(USER, {
      ownerService: "rules",
      kind: "penalty_due",
      ref: "a",
    });
    await first.service.sync(USER, "rules", [item("a")]);
    const second = setup(first.store);
    const view = await second.service.view(USER);
    expect(view.doneTodayCount).toBe(1);
    expect(view.items[0]?.messagedAt).not.toBeNull();
  });
});

describe("GET /action-items", () => {
  it("returns the new fields in the response contract", async () => {
    const { service } = setup();
    await service.sync(USER, "rules", [item("a")]);
    const app = createApp(loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" }), {
      actionItems: service,
    });
    await app.ready();
    const res = await app.inject({
      method: "GET",
      url: "/action-items",
      headers: { "x-user-id": USER },
    });
    const body = ActionItemsResponseSchema.parse(res.json());
    expect(res.json().data).toMatchObject({
      doneTodayCount: 0,
      nextDigest: { itemCount: 1 },
      items: [{ ref: "a", messagedAt: null, inNextDigest: true }],
    });
    expect(body.ok).toBe(true);
    await app.close();
  });
});
