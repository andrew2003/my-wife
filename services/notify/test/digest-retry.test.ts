import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { ActionItemReport } from "@my-wife/contracts";
import { createActionItemService } from "../src/action-items/action-item-service";
import { buildTodoDigestMessage } from "../src/action-items/digest-message";
import { createActionItemDigestRunner } from "../src/action-items/digest-runner";
import { createApp } from "../src/app";
import { InMemoryInbox } from "../src/dispatch/dispatcher";

const USER = "u1";
const item: ActionItemReport = {
  kind: "penalty_due",
  ownerService: "rules",
  ref: "p1",
  title: { key: "todo.penalty_due", params: {} },
  dueAt: null,
  link: "/penalties",
};

async function setup() {
  let now = new Date("2026-11-03T00:00:00Z"); // 07:00 in the default zone
  const fail = { secondRead: false, send: false };
  const sent: string[] = [];
  const errors: object[] = [];
  const service = createActionItemService({
    now: () => now,
    settings: {
      get: async () => {
        if (fail.secondRead) throw new Error("identity answered 503");
        return {};
      },
    },
    sendDigest: async (_userId, _items, slot) => {
      if (fail.send) throw new Error("send failed");
      sent.push(slot ?? "");
    },
  });
  const runner = createActionItemDigestRunner({
    now: () => now,
    userIds: () => service.userIds(),
    settings: { get: async () => ({}) },
    runDigest: (userId, slot) => service.runDigest(userId, slot),
    log: { error: (details) => errors.push(details) },
  });
  await service.sync(USER, "rules", [item]);
  const tick = async (iso: string) => {
    now = new Date(iso);
    await runner.run();
  };
  return { fail, sent, errors, tick };
}

describe("a digest that fails is retried", () => {
  it.each(["secondRead", "send"] as const)("when %s fails", async (failure) => {
    const { fail, sent, errors, tick } = await setup();
    fail[failure] = true;
    await tick("2026-11-03T00:00:00Z");
    expect(sent).toEqual([]);
    expect(errors).toHaveLength(1);
    fail[failure] = false;
    await tick("2026-11-03T00:01:00Z");
    await tick("2026-11-03T00:02:00Z");
    expect(sent).toEqual(["2026-11-03-morning"]);
  });
});

describe("a repeated digest of the same slot", () => {
  it("keeps one inbox entry", async () => {
    const inbox = new InMemoryInbox();
    const app = createApp(loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" }), {
      inbox,
    });
    const at = new Date("2026-11-03T00:00:00Z");
    for (const offset of [0, 60_000]) {
      await app.deliverOutbound(
        USER,
        buildTodoDigestMessage(USER, [], "vi", new Date(+at + offset), "2026-11-03-morning"),
      );
    }
    expect(await inbox.list(USER)).toHaveLength(1);
    await app.close();
  });
});
