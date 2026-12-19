import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import {
  createActionItemDigestRunner,
  type ActionItemDigestRunnerDeps,
} from "../src/action-items/digest-runner";
import { buildTodoDigestMessage } from "../src/action-items/digest-message";
import { createActionItemSettingsReader } from "../src/action-items/settings";
import type { ActionItemSettings } from "../src/action-items/action-item-service";
import { createApp } from "../src/app";
import { InMemoryInbox } from "../src/dispatch/dispatcher";

const USER = "u1";
/** 07:00 in the default zone: the morning digest is due. */
const START = Date.parse("2026-11-03T00:00:00Z");

function setup(settings: ActionItemSettings = {}, error: unknown = new Error("send failed")) {
  let now = new Date(START);
  const fail = { on: true };
  const attempts: { minute: number; slot: string }[] = [];
  const logs: Record<string, unknown>[] = [];
  const deps: ActionItemDigestRunnerDeps = {
    now: () => now,
    userIds: async () => [USER],
    settings: { get: async () => settings },
    runDigest: async (_userId, slot) => {
      attempts.push({ minute: (now.getTime() - START) / 60_000, slot });
      if (fail.on) throw error;
    },
    log: { error: (details) => logs.push(details as Record<string, unknown>) },
  };
  const runner = createActionItemDigestRunner(deps);
  /** One tick a minute, both ends included. */
  const ticks = async (fromMinute: number, toMinute: number) => {
    for (let m = fromMinute; m <= toMinute; m++) {
      now = new Date(START + m * 60_000);
      await runner.run();
    }
  };
  return { fail, attempts, logs, ticks };
}

describe("a digest send that keeps failing", () => {
  it.each([
    // retries (notify.delivery_retries), minutes of the attempts
    [undefined, [0, 1, 3, 13]],
    [0, [0]],
    [1, [0, 1]],
    [5, [0, 1, 3, 13, 23, 33]],
  ])("is backed off and bounded with %s retries", async (deliveryRetries, minutes) => {
    const { attempts, logs, ticks } = setup({ deliveryRetries });
    await ticks(0, 600);
    expect(attempts.map((a) => a.minute)).toEqual(minutes);
    expect(logs.map((l) => l.gaveUp)).toEqual(minutes.map((_, i) => i === minutes.length - 1));
  });

  it("starts afresh at the evening digest and on the next day", async () => {
    const { attempts, ticks } = setup({ deliveryRetries: 1 });
    await ticks(0, 26 * 60);
    expect(attempts.map((a) => a.slot)).toEqual([
      "2026-11-03-morning",
      "2026-11-03-morning",
      "2026-11-03-evening",
      "2026-11-03-evening",
      "2026-11-04-morning",
      "2026-11-04-morning",
    ]);
  });

  it("sends once when the chat works again during the backoff", async () => {
    const { fail, attempts, ticks } = setup();
    await ticks(0, 1);
    fail.on = false;
    await ticks(2, 120);
    expect(attempts.map((a) => a.minute)).toEqual([0, 1, 3]);
  });

  it("logs what kind of failure it was", async () => {
    const { logs, ticks } = setup({}, new Error("telegram sendMessage failed with HTTP 403"));
    await ticks(0, 0);
    expect(logs[0]).toMatchObject({
      userId: USER,
      slot: "2026-11-03-morning",
      attempt: 1,
      reason: "Error",
      source: "telegram",
      status: 403,
    });
  });

  it("logs the codes of a network failure and its cause", async () => {
    const error = Object.assign(new TypeError("fetch failed"), {
      cause: Object.assign(new Error("connect"), { code: "ECONNREFUSED" }),
    });
    const { logs, ticks } = setup({}, error);
    await ticks(0, 0);
    expect(logs[0]).toMatchObject({
      reason: "TypeError",
      causeName: "Error",
      causeCode: "ECONNREFUSED",
    });
  });

  it("never logs the error text, which may carry a token or user data", async () => {
    const secret = "123456:AAsecretToken";
    const error = Object.assign(
      new Error(`discord POST /channels/998877/messages failed https://x/bot${secret} rent 5000`),
      { code: secret, cause: new Error(`https://x/bot${secret}`) },
    );
    const { logs, ticks } = setup({}, error);
    await ticks(0, 0);
    const text = JSON.stringify(logs);
    for (const leak of [secret, "998877", "rent", "https"]) expect(text).not.toContain(leak);
    expect(logs[0]).toMatchObject({ source: "discord" });
  });
});

describe("the retry limit", () => {
  it("is read from notify.delivery_retries", async () => {
    const read = createActionItemSettingsReader("http://identity", async () =>
      Response.json({ data: { values: { "notify.delivery_retries": 7 } } }),
    );
    expect(await read(USER)).toEqual({ deliveryRetries: 7 });
  });
});

describe("an item that arrives before the retry", () => {
  it("is counted in the inbox entry as well as in the chat message", async () => {
    const inbox = new InMemoryInbox();
    const app = createApp(loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" }), {
      inbox,
    });
    const item = {
      kind: "penalty_due" as const,
      ownerService: "rules" as const,
      ref: "p1",
      title: { key: "todo.penalty_due", params: {} },
      openedAt: new Date(START).toISOString(),
      urgent: true,
      dueAt: null,
      link: "/penalties",
    };
    const slot = "2026-11-03-morning";
    for (const [minute, items] of [
      [0, [item]],
      [1, [item, { ...item, ref: "p2" }]],
    ] as const) {
      await app.deliverOutbound(
        USER,
        buildTodoDigestMessage(USER, [...items], "vi", new Date(START + minute * 60_000), slot),
      );
    }
    const entries = await inbox.list(USER);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.message.message.params).toEqual({ count: 2 });
    // The entry keeps its place in the inbox.
    expect(entries[0]!.message.createdAt).toBe(new Date(START).toISOString());
    await app.close();
  });
});
