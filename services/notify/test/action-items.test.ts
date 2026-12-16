import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import {
  ActionItemKindSchema,
  ActionItemSchema,
  ActionItemsResponseSchema,
  type ActionItemReport,
} from "@my-wife/contracts";
import { createApp } from "../src/app";
import { createActionItemService } from "../src/action-items/action-item-service";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const USER = "u1";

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

function setup(reminderHours?: number) {
  let now = new Date("2026-11-02T00:00:00Z");
  const sent: { userId: string; refs: string[] }[] = [];
  const service = createActionItemService({
    now: () => now,
    settings: { get: async () => ({ dueReminderHours: reminderHours }) },
    sendDigest: async (userId, items) => void sent.push({ userId, refs: items.map((i) => i.ref) }),
  });
  return { service, sent, setNow: (d: string) => (now = new Date(d)) };
}

describe("action item contract", () => {
  it("has the twelve kinds and no read state", () => {
    expect(ActionItemKindSchema.options).toHaveLength(12);
    expect(Object.keys(ActionItemSchema.shape)).not.toContain("read");
    expect(ActionItemKindSchema.options).toContain("task_late");
    expect(ActionItemKindSchema.options).toContain("calendar_not_connected");
    expect(ActionItemSchema.safeParse(item("a")).success).toBe(false);
    const open = item("a", { openedAt: "2026-11-02T00:00:00.000Z", urgent: true });
    expect(ActionItemSchema.safeParse(open).success).toBe(true);
  });
});

describe("action item digest", () => {
  it("sends nothing when the list is empty", async () => {
    const { service, sent } = setup();
    expect(await service.runDigest(USER)).toBe(0);
    expect(sent).toEqual([]);
  });

  it("sends one digest with all open items", async () => {
    const { service, sent } = setup();
    await service.sync(USER, "rules", [item("a"), item("b")]);
    expect(await service.runDigest(USER)).toBe(2);
    expect(sent).toEqual([{ userId: USER, refs: ["a", "b"] }]);
  });

  it("never repeats an item already messaged", async () => {
    const { service, sent } = setup();
    await service.sync(USER, "rules", [item("a")]);
    await service.runDigest(USER);
    await service.sync(USER, "rules", [item("a"), item("b")]);
    await service.runDigest(USER);
    await service.runDigest(USER);
    expect(sent.map((s) => s.refs)).toEqual([["a"], ["b"]]);
  });

  it("mentions an item again once when its due time comes within the reminder window", async () => {
    const { service, sent, setNow } = setup(24);
    await service.sync(USER, "rules", [item("a", { dueAt: "2026-11-05T00:00:00.000Z" })]);
    await service.runDigest(USER);
    setNow("2026-11-03T12:00:00Z"); // 36 h before
    expect(await service.runDigest(USER)).toBe(0);
    setNow("2026-11-04T06:00:00Z"); // 18 h before
    expect(await service.runDigest(USER)).toBe(1);
    expect(await service.runDigest(USER)).toBe(0);
    expect(sent.map((s) => s.refs)).toEqual([["a"], ["a"]]);
  });

  it("uses the registry default window when the setting is absent", async () => {
    const { service, setNow } = setup();
    await service.sync(USER, "rules", [item("a", { dueAt: "2026-11-05T00:00:00.000Z" })]);
    await service.runDigest(USER);
    setNow("2026-11-04T06:00:00Z");
    expect(await service.runDigest(USER)).toBe(1);
  });
});

describe("resolved items", () => {
  it("disappear from the list when the owner no longer reports them", async () => {
    const { service } = setup();
    await service.sync(USER, "rules", [item("a"), item("b")]);
    await service.sync(USER, "rules", [item("b")]);
    expect((await service.list(USER)).map((i) => i.ref)).toEqual(["b"]);
  });

  it("only replaces the reporting owner's items", async () => {
    const { service } = setup();
    await service.sync(USER, "rules", [item("a")]);
    await service.sync(USER, "budget", [
      item("t", { ownerService: "budget", kind: "transaction_unassigned" }),
    ]);
    await service.sync(USER, "rules", []);
    expect((await service.list(USER)).map((i) => i.ref)).toEqual(["t"]);
  });

  it("treats a returning item as new", async () => {
    const { service, sent } = setup();
    await service.sync(USER, "rules", [item("a")]);
    await service.runDigest(USER);
    await service.sync(USER, "rules", []);
    await service.sync(USER, "rules", [item("a")]);
    await service.runDigest(USER);
    expect(sent).toHaveLength(2);
  });

  it("rejects items that name another owner", async () => {
    const { service } = setup();
    await expect(service.sync(USER, "budget", [item("a")])).rejects.toThrow();
  });
});

describe("action item routes", () => {
  it("syncs and lists per user", async () => {
    const { service } = setup();
    const app = createApp(config, { actionItems: service });
    const put = await app.inject({
      method: "PUT",
      url: "/action-items",
      headers: { "x-user-id": USER },
      payload: { ownerService: "rules", items: [item("a")] },
    });
    expect(put.statusCode).toBe(200);
    const res = await app.inject({
      method: "GET",
      url: "/action-items",
      headers: { "x-user-id": USER },
    });
    const body = ActionItemsResponseSchema.parse(res.json());
    expect(body.ok && body.data.items.map((i) => i.ref)).toEqual(["a"]);
    const other = await app.inject({
      method: "GET",
      url: "/action-items",
      headers: { "x-user-id": "u2" },
    });
    expect(other.json().data.items).toEqual([]);
    const anon = await app.inject({ method: "GET", url: "/action-items" });
    expect(anon.statusCode).toBe(401);
    const bad = await app.inject({
      method: "PUT",
      url: "/action-items",
      headers: { "x-user-id": USER },
      payload: { nope: 1 },
    });
    expect(bad.statusCode).toBe(400);
  });
});

describe("digest time wiring", () => {
  it("runs the action item digest when a digest time arrives, once per day", async () => {
    const { createDispatcher, InMemoryInbox } = await import("../src/dispatch/dispatcher");
    const { SETTINGS } = await import("@my-wife/contracts");
    const calls: string[] = [];
    let now = new Date("2026-11-02T23:30:00Z"); // 06:30 local, before 07:00
    const dispatcher = createDispatcher({
      now: () => now,
      settings: {
        get: async () => ({
          quietHours: SETTINGS["notify.quiet_hours"].default,
          timeZone: "Asia/Ho_Chi_Minh",
        }),
      },
      inbox: new InMemoryInbox(),
      deliver: async () => {},
      deliverDigest: async () => {},
      publish: async () => {},
      runActionItemDigest: async (u) => void calls.push(u),
    });
    await dispatcher.runDigests([USER]);
    expect(calls).toEqual([]);
    now = new Date("2026-11-03T00:05:00Z"); // 07:05 local
    await dispatcher.runDigests([USER]);
    await dispatcher.runDigests([USER]);
    expect(calls).toEqual([USER]);
  });
});

describe("digest message wiring", () => {
  it("renders the digest from the locale key and sends it through the dispatcher inbox", async () => {
    const { buildTodoDigestMessage, renderTodoDigest } =
      await import("../src/action-items/digest-message");
    const { createDispatcher, InMemoryInbox } = await import("../src/dispatch/dispatcher");
    const { SETTINGS } = await import("@my-wife/contracts");
    const delivered: string[] = [];
    const now = new Date("2026-11-03T00:05:00Z"); // 07:05 local, outside quiet hours
    const items = createActionItemService({
      now: () => now,
      settings: { get: async () => ({}) },
      sendDigest: async (userId, list) => {
        const msg = buildTodoDigestMessage(userId, list, "en", now);
        await dispatcher.send(userId, msg);
        delivered.push(renderTodoDigest(msg));
      },
    });
    const dispatcher = createDispatcher({
      now: () => now,
      settings: {
        get: async () => ({
          quietHours: SETTINGS["notify.quiet_hours"].default,
          timeZone: "Asia/Ho_Chi_Minh",
        }),
      },
      inbox: new InMemoryInbox(),
      deliver: async () => {},
      deliverDigest: async () => {},
      publish: async () => {},
      runActionItemDigest: (u) => items.runDigest(u),
    });
    await items.sync(USER, "rules", [item("a"), item("b")]);
    await dispatcher.runDigests([USER]);
    expect(delivered).toEqual(["You have 2 things to do. Open the To do list to see them."]);
  });

  it("does not run the digest inside quiet hours or before the digest time", async () => {
    const { createDispatcher, InMemoryInbox } = await import("../src/dispatch/dispatcher");
    const { SETTINGS } = await import("@my-wife/contracts");
    const calls: string[] = [];
    let now = new Date("2026-11-02T23:00:00Z"); // 06:00 local: quiet hours, before 07:00
    const dispatcher = createDispatcher({
      now: () => now,
      settings: {
        get: async () => ({
          quietHours: SETTINGS["notify.quiet_hours"].default,
          timeZone: "Asia/Ho_Chi_Minh",
        }),
      },
      inbox: new InMemoryInbox(),
      deliver: async () => {},
      deliverDigest: async () => {},
      publish: async () => {},
      runActionItemDigest: async (u) => void calls.push(u),
    });
    await dispatcher.runDigests([USER]);
    expect(calls).toEqual([]);
    now = new Date("2026-11-03T00:10:00Z"); // 07:10 local
    await dispatcher.runDigests([USER]);
    expect(calls).toEqual([USER]);
  });
});

describe("PUT validation", () => {
  it("returns 400 when an item names another owner than the body", async () => {
    const { service } = setup();
    const app = createApp(config, { actionItems: service });
    const res = await app.inject({
      method: "PUT",
      url: "/action-items",
      headers: { "x-user-id": USER },
      payload: { ownerService: "budget", items: [item("a")] },
    });
    expect(res.statusCode).toBe(400);
    expect((await service.list(USER)).length).toBe(0);
  });
});

describe("opened time and urgency", () => {
  const openedAts = async (service: ReturnType<typeof setup>["service"]) =>
    (await service.list(USER)).map((i) => i.openedAt);

  it("stamps the time an item was first reported and keeps it while it stays open", async () => {
    const { service, setNow } = setup();
    await service.sync(USER, "rules", [item("a")]);
    setNow("2026-11-03T00:00:00Z");
    await service.sync(USER, "rules", [item("a")]);
    expect(await openedAts(service)).toEqual(["2026-11-02T00:00:00.000Z"]);
  });

  it("opens a resolved item anew when its condition returns", async () => {
    const { service, setNow } = setup();
    await service.sync(USER, "rules", [item("a")]);
    await service.sync(USER, "rules", []);
    setNow("2026-11-03T00:00:00Z");
    await service.sync(USER, "rules", [item("a")]);
    expect(await openedAts(service)).toEqual(["2026-11-03T00:00:00.000Z"]);
  });

  it("takes the opened time of the owner when it gives one", async () => {
    const { service } = setup();
    await service.sync(USER, "rules", [item("a", { openedAt: "2026-11-01T08:00:00.000Z" })]);
    await service.sync(USER, "rules", [item("a")]);
    expect(await openedAts(service)).toEqual(["2026-11-01T08:00:00.000Z"]);
  });

  it.each(ActionItemKindSchema.options)("gives %s its default urgency", async (kind) => {
    const { service } = setup();
    await service.sync(USER, "rules", [item("a", { kind })]);
    expect((await service.list(USER))[0]?.urgent).toBe(kind !== "setup_incomplete");
  });

  it("takes the urgency of the owner when it gives one", async () => {
    const { service } = setup();
    await service.sync(USER, "rules", [item("a", { urgent: false })]);
    expect((await service.list(USER))[0]?.urgent).toBe(false);
  });

  it("answers both fields on the list route", async () => {
    const { service } = setup();
    const app = await createApp(config, { actionItems: service });
    const headers = { "x-user-id": USER };
    const put = await app.inject({
      method: "PUT",
      url: "/action-items",
      headers,
      payload: { ownerService: "rules", items: [item("a")] },
    });
    expect(put.statusCode).toBe(200);
    const res = await app.inject({ method: "GET", url: "/action-items", headers });
    const body = ActionItemsResponseSchema.parse(res.json());
    expect(body).toMatchObject({
      ok: true,
      data: { items: [{ openedAt: "2026-11-02T00:00:00.000Z", urgent: true }] },
    });
    await app.close();
  });
});
