import { describe, expect, it } from "vitest";
import type { ActionItemReport } from "@my-wife/contracts";
import { createActionItemService } from "../src/action-items/action-item-service";
import { createActionItemDigestRunner } from "../src/action-items/digest-runner";
import { createActionItemSettingsReader } from "../src/action-items/settings";

const USER = "u1";
const TZ = "Asia/Ho_Chi_Minh"; // UTC+7
const EVENING = "2026-11-02T14:40:00Z"; // 21:40 local, after the default evening time
const NEXT_EVENING = "2026-11-03T14:40:00Z";

const item: ActionItemReport = {
  kind: "penalty_due",
  ownerService: "rules",
  ref: "p1",
  title: { key: "todo.penalty_due", params: {} },
  dueAt: null,
  link: "/penalties",
};

/** A stand-in for `GET /settings` of identity, with the stored values changeable as by a PUT. */
function fakeIdentity() {
  const state = { values: {} as Record<string, unknown>, down: false, callers: [] as string[] };
  const fetchFn = (async (url: string, init?: RequestInit) => {
    expect(url).toBe("http://identity/settings");
    state.callers.push((init?.headers as Record<string, string>)["x-user-id"]!);
    if (state.down) return new Response("", { status: 503 });
    return new Response(JSON.stringify({ ok: true, data: { values: state.values } }));
  }) as typeof fetch;
  return { state, fetchFn };
}

async function setup() {
  let now = new Date(EVENING);
  const sent: string[][] = [];
  const identity = fakeIdentity();
  const settings = { get: createActionItemSettingsReader("http://identity", identity.fetchFn) };
  const service = createActionItemService({
    now: () => now,
    settings,
    sendDigest: async (_userId, items) => void sent.push(items.map((i) => i.ref)),
  });
  const runner = createActionItemDigestRunner({
    now: () => now,
    userIds: () => service.userIds(),
    settings: { get: async () => ({ timeZone: TZ }) },
    runDigest: (userId) => service.runDigest(userId),
  });
  await service.sync(USER, "rules", [item]);
  return {
    service,
    runner,
    sent,
    identity: identity.state,
    setNow: (iso: string) => (now = new Date(iso)),
  };
}

describe("notify.todo_digest_enabled", () => {
  it.each([
    ["unset", {}, [["p1"]]],
    ["true", { "notify.todo_digest_enabled": true }, [["p1"]]],
    ["false", { "notify.todo_digest_enabled": false }, []],
  ])("at the evening time, when %s", async (_name, values, expected) => {
    const { runner, sent, identity } = await setup();
    identity.values = values;
    await runner.run();
    expect(sent).toEqual(expected);
    expect(identity.callers).toContain(USER);
  });

  it("honours a changed value from the next digest, without losing the items", async () => {
    const { runner, sent, identity, setNow } = await setup();
    identity.values = { "notify.todo_digest_enabled": false };
    await runner.run();
    expect(sent).toEqual([]);
    identity.values = { "notify.todo_digest_enabled": true };
    setNow(NEXT_EVENING);
    await runner.run();
    expect(sent).toEqual([["p1"]]);
  });

  it("previews no next digest while off, and keeps the items on the list", async () => {
    const { service, identity } = await setup();
    identity.values = { "notify.todo_digest_enabled": false };
    const view = await service.view(USER);
    expect(view.nextDigest).toBeNull();
    expect(view.items.map((i) => [i.ref, i.inNextDigest])).toEqual([["p1", false]]);
  });

  it("sends nothing when the setting cannot be read, so an off switch is never overridden", async () => {
    const { service, sent, identity } = await setup();
    identity.down = true;
    await expect(service.runDigest(USER)).rejects.toThrow();
    expect(sent).toEqual([]);
  });

  it("still lists and records messages when the setting cannot be read", async () => {
    const { service, identity } = await setup();
    identity.down = true;
    expect((await service.view(USER)).items).toHaveLength(1);
    expect(
      await service.markMessaged(USER, { ownerService: "rules", kind: "penalty_due", ref: "p1" }),
    ).toBe(true);
  });
});
