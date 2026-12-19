import { describe, expect, it } from "vitest";
import { createActionItemDigestRunner } from "../src/action-items/digest-runner";
import { renderMessage } from "../src/i18n";

const TZ = "Asia/Ho_Chi_Minh"; // UTC+7

function setup(settings: Record<string, unknown> = {}) {
  let now = new Date("2026-11-02T23:30:00Z"); // 06:30 local
  const runs: string[] = [];
  const runner = createActionItemDigestRunner({
    now: () => now,
    userIds: async () => ["u1"],
    settings: { get: async () => ({ timeZone: TZ, ...settings }) },
    runDigest: async (u) => void runs.push(u),
  });
  return { runner, runs, setNow: (iso: string) => (now = new Date(iso)) };
}

describe("action item digest runner", () => {
  it.each([
    ["before the morning time", "2026-11-02T23:30:00Z", {}, 0],
    ["at the default morning time", "2026-11-03T00:00:00Z", {}, 1],
    ["before a custom morning time", "2026-11-03T00:30:00Z", { morningDigestTime: "08:00" }, 0],
    ["at a custom morning time", "2026-11-03T01:00:00Z", { morningDigestTime: "08:00" }, 1],
    ["at a custom evening time", "2026-11-03T12:00:00Z", { eveningDigestTime: "19:00" }, 1],
  ])("%s", async (_name, at, settings, expected) => {
    const { runner, runs, setNow } = setup(settings);
    setNow(at);
    await runner.run();
    expect(runs).toHaveLength(expected);
  });

  it("runs once per user, local day and digest, and again the next day", async () => {
    const { runner, runs, setNow } = setup();
    setNow("2026-11-03T00:05:00Z"); // 07:05 local
    await runner.run();
    await runner.run();
    expect(runs).toHaveLength(1);
    setNow("2026-11-03T14:40:00Z"); // 21:40 local, after the evening time
    await runner.run();
    await runner.run();
    expect(runs).toHaveLength(2);
    setNow("2026-11-04T00:05:00Z");
    await runner.run();
    expect(runs).toHaveLength(3);
  });

  it("sends one digest when both times have passed (late start)", async () => {
    const { runner, runs, setNow } = setup();
    setNow("2026-11-03T14:00:00Z"); // 21:00 local
    await runner.run();
    expect(runs.filter((u) => u === "u1")).toEqual(["u1"]);
  });

  it("keeps going when one user fails", async () => {
    const runs: string[] = [];
    const runner = createActionItemDigestRunner({
      now: () => new Date("2026-11-03T05:00:00Z"),
      userIds: async () => ["bad", "u1"],
      settings: { get: async () => ({ timeZone: TZ }) },
      runDigest: async (u) => {
        if (u === "bad") throw new Error("boom");
        runs.push(u);
      },
    });
    await runner.run();
    expect(runs).toEqual(["u1"]);
  });
});

describe("notify.todo_digest text", () => {
  it.each([
    ["en", "Honey, you still have 4 things to handle on the site."],
    ["vi", "Anh yêu ơi, anh còn 4 việc cần xử lý trên web nha."],
  ] as const)("reads as the canvas sentence in %s", (locale, text) => {
    expect(renderMessage({ key: "notify.todo_digest", params: { count: 4 } }, locale)).toBe(text);
  });
});
