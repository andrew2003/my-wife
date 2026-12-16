import { describe, expect, it } from "vitest";
import { createHistorySource, createTimetableSource, ExportSourceError } from "../src";

const review = {
  weekId: "w1",
  firstDay: "2026-12-14",
  open: true,
  tasks: {
    planned: 1,
    completed: 1,
    carried: 0,
    open: 0,
    completedTasks: [],
    perDay: [14, 15, 16, 17, 18, 19, 20].map((d) => ({
      day: `2026-12-${d}`,
      planned: 0,
      completed: 0,
    })),
  },
  late: { count: 0 },
  focus: { minutes: 0 },
  estimates: { measured: 0, overran: 0, estimatedMinutes: 0, actualMinutes: 0 },
  suggestions: [],
  faults: { totalPoints: 0, scaleMax: 10, cleanWeekStreak: 0, items: [] },
  spending: { spentVnd: 0, overspentExcessVnd: 0, overspent: [] },
  notes: { wentWell: [], watchOut: [] },
};

type Answers = { week?: string | null; zone?: string; dayStatus?: number };

function fakeFetch(a: Answers = {}) {
  const calls: string[] = [];
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
  const fn = (async (url: string, init?: RequestInit) => {
    calls.push(`${url} ${(init?.headers as Record<string, string>)["x-user-id"]}`);
    const path = new URL(url).pathname;
    if (path === "/settings") {
      return json(200, { ok: true, data: { values: { "calendar.time_zone": a.zone ?? "UTC" } } });
    }
    if (path === "/weeks/current") {
      return a.week === null
        ? json(404, { ok: false, error: { code: "schedule.week_not_found", message: "none" } })
        : json(200, {
            ok: true,
            data: { week: { id: "w1", firstDay: a.week ?? "2026-12-14", state: "active" } },
          });
    }
    if (path === "/weeks/w1/review") return json(200, { ok: true, data: { review } });
    const date = path.split("/").at(-1)!;
    return json(a.dayStatus ?? 200, { ok: true, data: { date, dayOff: false, blocks: [] } });
  }) as unknown as typeof fetch;
  return { fn, calls };
}

const source = (f: typeof fetch, now: string) =>
  createTimetableSource({
    scheduleUrl: () => "http://schedule",
    identityUrl: "http://identity",
    now: () => new Date(now),
    fetch: f,
  });

describe("timetable export source", () => {
  it("takes today in the user's time zone and the seven days of the current week", async () => {
    const { fn, calls } = fakeFetch({ zone: "Asia/Ho_Chi_Minh" });
    // 20:00 UTC on the 15th is already the 16th in Ho Chi Minh City.
    const data = await source(fn, "2026-12-15T20:00:00Z")("u1");
    expect(data.today.date).toBe("2026-12-16");
    expect(data.week.map((d) => d.date)).toEqual(
      [14, 15, 16, 17, 18, 19, 20].map((d) => `2026-12-${d}`),
    );
    expect(data.review?.tasks.planned).toBe(1);
    expect(calls.every((c) => c.endsWith(" u1"))).toBe(true);
  });

  it("uses the Monday week of today when there is no week yet", async () => {
    const data = await source(fakeFetch({ week: null }).fn, "2026-12-20T10:00:00Z")("u1");
    expect(data.week[0]?.date).toBe("2026-12-14");
    expect(data.review).toBeNull();
  });

  it("leaves out a latest week that does not hold today, its review included", async () => {
    const { fn, calls } = fakeFetch({ week: "2026-12-21" });
    const data = await source(fn, "2026-12-16T10:00:00Z")("u1");
    expect(data.week[0]?.date).toBe("2026-12-14");
    expect(data.review).toBeNull();
    expect(calls.some((c) => c.includes("/review"))).toBe(false);
  });

  it("fails instead of exporting a partial timetable", async () => {
    await expect(
      source(fakeFetch({ dayStatus: 500 }).fn, "2026-12-16T10:00:00Z")("u1"),
    ).rejects.toBeInstanceOf(ExportSourceError);
  });
});

describe("history export source", () => {
  it("reads the budget export and fails when it is missing", async () => {
    const answer = (status: number) =>
      (async () =>
        new Response(JSON.stringify({ ok: status === 200, data: { weeks: [], cycles: [] } }), {
          status,
        })) as unknown as typeof fetch;
    expect(await createHistorySource("http://budget", answer(200))("u1")).toEqual({
      weeks: [],
      cycles: [],
    });
    await expect(createHistorySource("http://budget", answer(404))("u1")).rejects.toBeInstanceOf(
      ExportSourceError,
    );
  });
});
