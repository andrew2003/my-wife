import { describe, expect, it } from "vitest";
import type { ActionItemReport } from "@my-wife/contracts";
import { createActionItemService } from "../src/action-items/action-item-service";
import { createActionItemDigestRunner } from "../src/action-items/digest-runner";
import { createActionItemSettingsReader } from "../src/action-items/settings";

const USER = "u1";

const item: ActionItemReport = {
  kind: "penalty_due",
  ownerService: "rules",
  ref: "p1",
  title: { key: "todo.penalty_due", params: {} },
  dueAt: null,
  link: "/penalties",
};

/** The digest job wired as in main.ts: one identity reader for the runner and the service. */
async function setup(values: Record<string, unknown>, start: string) {
  let now = new Date(start);
  const identity = { values, down: false };
  const sent: string[] = [];
  const fetchFn = (async () =>
    identity.down
      ? new Response("", { status: 503 })
      : new Response(
          JSON.stringify({ ok: true, data: { values: identity.values } }),
        )) as typeof fetch;
  const get = createActionItemSettingsReader("http://identity", fetchFn);
  const service = createActionItemService({
    now: () => now,
    settings: { get },
    sendDigest: async () => void sent.push(now.toISOString()),
  });
  const runner = createActionItemDigestRunner({
    now: () => now,
    userIds: () => service.userIds(),
    settings: { get },
    runDigest: (userId) => service.runDigest(userId),
  });
  await service.sync(USER, "rules", [item]);
  const tick = async (iso: string) => {
    now = new Date(iso);
    await runner.run();
  };
  return { service, identity, sent, tick };
}

describe("to-handle digest at the user's own settings", () => {
  // The default zone is UTC+7, the default times 07:00 and 21:30.
  it.each([
    [
      "a later morning time",
      { "notify.morning_digest_time": "09:00" },
      "2026-11-03T00:00:00Z", // 07:00 local, the default time
      "2026-11-03T02:00:00Z", // 09:00 local
    ],
    [
      "a later evening time",
      { "notify.morning_digest_time": "23:00", "notify.evening_digest_time": "22:30" },
      "2026-11-03T14:30:00Z", // 21:30 local, the default time
      "2026-11-03T15:30:00Z", // 22:30 local
    ],
    [
      "another time zone",
      { "calendar.time_zone": "Europe/London" },
      "2026-11-03T00:00:00Z", // 07:00 in the default zone
      "2026-11-03T07:00:00Z", // 07:00 in London
    ],
  ])("sends at %s and not at the default", async (_name, values, atDefault, atOwn) => {
    const { sent, tick } = await setup(values, atDefault);
    await tick(atDefault);
    expect(sent).toEqual([]);
    await tick(atOwn);
    expect(sent).toEqual([new Date(atOwn).toISOString()]);
  });

  it.each([
    ["the default 24 hours", {}, 1],
    ["a changed 48 hours", { "notify.todo_due_reminder_hours": 48 }, 2],
  ])("reminds of a due item with %s", async (_name, values, expected) => {
    const { service, sent, tick } = await setup(values, "2026-11-03T00:00:00Z");
    // Due 36 hours after the evening digest of 3 November.
    await service.sync(USER, "rules", [{ ...item, dueAt: "2026-11-05T02:30:00Z" }]);
    await tick("2026-11-03T00:00:00Z");
    await tick("2026-11-03T14:30:00Z");
    expect(sent).toHaveLength(expected);
  });

  it("applies a change made while the job is running", async () => {
    const { identity, sent, tick } = await setup({}, "2026-11-02T23:00:00Z");
    identity.values = { "notify.morning_digest_time": "08:00" };
    await tick("2026-11-03T00:00:00Z");
    expect(sent).toEqual([]);
    await tick("2026-11-03T01:00:00Z");
    expect(sent).toHaveLength(1);
  });

  it("sends nothing while identity cannot be read, then sends once it can", async () => {
    const { identity, sent, tick } = await setup(
      { "notify.morning_digest_time": "06:00" },
      "2026-11-03T00:00:00Z",
    );
    identity.down = true;
    await tick("2026-11-03T00:00:00Z"); // after every default and own morning time
    expect(sent).toEqual([]);
    identity.down = false;
    await tick("2026-11-03T00:01:00Z");
    expect(sent).toHaveLength(1);
  });
});
