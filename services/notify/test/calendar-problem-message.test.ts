import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { ActionItemReport } from "@my-wife/contracts";
import { createActionItemService, createApp, InMemoryInbox } from "../src";

const DAY = new Date("2026-12-16T03:00:00.000Z"); // 10:00 local
const NIGHT = new Date("2026-12-16T18:00:00.000Z"); // 01:00 local, inside quiet hours

const problem = (
  provider: "google" | "apple",
  kind: "failed" | "mismatch" = "failed",
): ActionItemReport => ({
  kind: "channel_unhealthy",
  ownerService: "sync",
  ref: `calendar:${provider}`,
  title: {
    key: `sync.calendar.action.${kind}`,
    params: kind === "failed" ? { provider } : { provider, count: 2 },
  },
  dueAt: null,
  link: "/schedule/calendar",
});

function setup(now = DAY) {
  const clock = { now };
  const inbox = new InMemoryInbox();
  const digests: ActionItemReport[][] = [];
  const actionItems = createActionItemService({
    now: () => clock.now,
    settings: { get: async () => ({}) },
    sendDigest: async (_u, items) => void digests.push(items),
  });
  const app = createApp(loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" }), {
    actionItems,
    inbox,
    now: () => clock.now,
  });
  const put = async (items: ActionItemReport[]) => {
    const res = await app.inject({
      method: "PUT",
      url: "/action-items",
      headers: { "x-user-id": "u1" },
      payload: { ownerService: "sync", items },
    });
    expect(res.statusCode).toBe(200);
  };
  return { app, put, inbox, clock, actionItems, digests };
}

describe("a calendar problem reaches Messages", () => {
  it("once per problem, and again only after it was fixed", async () => {
    const t = setup();
    await t.put([problem("google")]);
    await t.put([problem("google")]);
    await t.put([problem("google", "mismatch")]);
    let entries = await t.inbox.list("u1");
    expect(entries).toHaveLength(1);
    expect(entries[0]!.message).toMatchObject({
      sourceService: "sync",
      class: "timed",
      message: { key: "sync.calendar.action.failed", params: { provider: "Google" } },
    });
    await t.put([]);
    t.clock.now = new Date(DAY.getTime() + 60_000);
    await t.put([problem("google", "mismatch")]);
    entries = await t.inbox.list("u1");
    expect(entries).toHaveLength(2);
    expect(entries[1]!.message.message).toEqual({
      key: "sync.calendar.action.mismatch",
      params: { provider: "Google", count: 2 },
    });
  });

  it("counts as a mention, so the digest does not repeat it", async () => {
    const t = setup();
    await t.put([problem("apple")]);
    expect(await t.actionItems.runDigest("u1")).toBe(0);
  });

  it("in quiet hours is only listed; the next digest mentions it", async () => {
    const t = setup(NIGHT);
    await t.put([problem("apple")]);
    expect(await t.inbox.list("u1")).toHaveLength(1);
    expect((await t.actionItems.view("u1")).items[0]).toMatchObject({
      messagedAt: null,
      inNextDigest: true,
    });
  });

  it("sends nothing for a calendar that is only not connected", async () => {
    const t = setup();
    await t.put([{ ...problem("apple"), kind: "calendar_not_connected" }]);
    expect(await t.inbox.list("u1")).toEqual([]);
  });
});
