import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { loadRemark } from "../lib/companion";
import { readRemarkFacts, screenNeedsFacts } from "../lib/companion-facts";
import { loadRoutinesRemarkFacts, routinesRemarkFacts } from "../lib/routines";

const routine = (over: Record<string, unknown>) => {
  const chosen = {
    id: "wake",
    kind: "wake",
    name: null,
    time: "06:30",
    leadMinutes: 0,
    level: "commit",
    commit: { method: "button", graceMinutes: 15, faultWeight: 1 },
    pendingChange: null,
    heldChanges: [],
    week: Array.from({ length: 7 }, (_, i) => ({ date: `2026-11-0${i + 2}`, mark: "none" })),
    streak: 0,
    ...over,
  };
  // Nothing is held unless a test says otherwise.
  const inForce = { time: chosen.time, dueTime: chosen.time, ...chosen.commit };
  return { inForce, ...chosen, ...over };
};
const wake = (over: Record<string, unknown> = {}) => routine({ streak: 5, ...over });
const sleep = (over: Record<string, unknown> = {}) =>
  routine({
    id: "sleep",
    kind: "sleep",
    time: "23:00",
    leadMinutes: 30,
    level: "track",
    streak: 2,
    ...over,
  });
const list = (routines: unknown[]) => async () =>
  new Response(JSON.stringify({ ok: true, data: { today: "2026-11-07", routines } }));

describe("routinesRemarkFacts", () => {
  const cases: [string, unknown[], unknown][] = [
    ["the demo values", [wake(), sleep()], { wakeStreak: 5, bedtimeReminder: "22:30" }],
    [
      "a reminder before midnight for a bedtime after it",
      [wake(), sleep({ time: "00:10", leadMinutes: 30 })],
      { wakeStreak: 5, bedtimeReminder: "23:40" },
    ],
    [
      "no lead",
      [wake({ streak: 0 }), sleep({ leadMinutes: 0 })],
      { wakeStreak: 0, bedtimeReminder: "23:00" },
    ],
    [
      "a held bedtime: the reminder follows the time in force",
      [
        wake(),
        sleep({
          time: "23:45",
          inForce: {
            time: "23:00",
            dueTime: "23:00",
            method: "web_activity",
            graceMinutes: 0,
            faultWeight: 1,
          },
        }),
      ],
      { wakeStreak: 5, bedtimeReminder: "22:30" },
    ],
    ["no wake routine", [sleep()], { wakeStreak: 0, bedtimeReminder: "22:30" }],
    ["sleep routine off, so no reminder goes out", [wake(), sleep({ level: "off" })], null],
    ["no sleep routine", [wake()], null],
  ];
  it.each(cases)("%s", async (_name, routines, expected) => {
    expect(await loadRoutinesRemarkFacts(list(routines))).toEqual(expected);
  });

  it("reads GET /api/routines", async () => {
    const urls: string[] = [];
    await loadRoutinesRemarkFacts(async (url) => {
      urls.push(url);
      return list([wake(), sleep()])();
    });
    expect(urls).toEqual(["/api/routines"]);
  });

  it("has no facts when the read fails or has a bad shape", async () => {
    expect(await loadRoutinesRemarkFacts(() => Promise.reject(new Error("x")))).toBeNull();
    expect(await loadRoutinesRemarkFacts(async () => new Response("", { status: 502 }))).toBeNull();
    expect(
      await loadRoutinesRemarkFacts(async () => new Response(JSON.stringify({ ok: true }))),
    ).toBeNull();
    expect(routinesRemarkFacts([])).toBeNull();
  });
});

describe("routines screen remark", () => {
  it("makes the panel wait for the facts and sends them to ai", async () => {
    expect(screenNeedsFacts("routines")).toBe(true);
    expect(screenNeedsFacts("routines-sleep")).toBe(false);
    for (const locale of ["vi", "en"] as const) {
      let body: unknown;
      await loadRemark(
        "routines",
        locale,
        async (_url, init) => {
          body = JSON.parse(String(init?.body));
          return new Response("", { status: 502 });
        },
        { wakeStreak: 5, bedtimeReminder: "22:30" },
      );
      expect(body).toEqual({
        screen: "routines",
        facts: { wakeStreak: 5, bedtimeReminder: "22:30" },
        locale,
      });
    }
    expect(readRemarkFacts("routines")).toBeUndefined();
  });

  it("publishes the facts from the levels screen and clears them on leave", () => {
    const source = readFileSync(new URL("../components/routines-screen.tsx", import.meta.url), {
      encoding: "utf8",
    });
    expect(source).toContain("loadRoutinesRemarkFacts()");
    expect(source).toContain('publishRemarkFacts("routines"');
    expect(source).toContain('clearRemarkFacts("routines")');
  });
});
