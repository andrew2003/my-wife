import { describe, expect, it } from "vitest";
import { createWakeLevelReader } from "../src/index";

const routine = (id: string, level: string) => ({
  id,
  kind: id === "wake" ? "wake" : "sleep",
  name: null,
  time: "06:30",
  leadMinutes: 10,
  level,
  commit: { method: "button", graceMinutes: 10, faultWeight: 1, weight: 1 },
  pendingChange: null,
  inForce: { time: "06:30", dueTime: "06:30", method: "button", graceMinutes: 10, faultWeight: 1 },
  heldChanges: [],
  week: Array.from({ length: 7 }, (_, i) => ({ date: `2026-12-2${i}`, mark: "none" })),
  streak: 0,
});
const reply = (routines: unknown[], status = 200) =>
  new Response(JSON.stringify({ ok: true, data: { today: "2026-12-22", routines } }), { status });

describe("wake-up level from schedule", () => {
  it("reads the level in force of the wake routine for the user", async () => {
    let call: [string, unknown] | undefined;
    const read = createWakeLevelReader({
      scheduleUrl: () => "http://schedule",
      fetch: async (url, init) => {
        call = [String(url), init?.headers];
        return reply([routine("sleep", "track"), routine("wake", "commit")]);
      },
    });
    expect(await read("ua")).toBe("commit");
    expect(call).toEqual(["http://schedule/routines", { "x-user-id": "ua" }]);
  });

  it("is undefined when the user has no wake routine", async () => {
    const read = createWakeLevelReader({
      scheduleUrl: () => "http://schedule",
      fetch: async () => reply([routine("sleep", "commit")]),
    });
    expect(await read("ua")).toBeUndefined();
  });

  it.each([
    ["an error status", () => reply([], 500)],
    ["an unexpected body", () => new Response("{}")],
  ])("rejects on %s", async (_name, answer) => {
    const read = createWakeLevelReader({
      scheduleUrl: () => "http://schedule",
      fetch: async () => answer(),
    });
    await expect(read("ua")).rejects.toThrow();
  });
});
