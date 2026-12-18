import { describe, expect, it } from "vitest";
import {
  LastSheetExportResponseSchema,
  SETTINGS,
  SheetExportResponseSchema,
} from "@my-wife/contracts";
import {
  createApp,
  ExportSourceError,
  InMemorySheetExportStore,
  SheetExportService,
  sheetLabels,
  type ExportHistory,
  type ExportTimetable,
  type SheetsClient,
} from "../src";

const HISTORY: ExportHistory = {
  weeks: [
    {
      cycleId: "c1",
      weekIndex: 2,
      firstDay: "2026-12-08",
      plannedVnd: 700000,
      spentVnd: 800000,
      overLimitVnd: 100000,
      penaltyVnd: 50000,
    },
  ],
  cycles: [
    {
      cycleId: "c1",
      sequence: 1,
      firstDay: "2026-12-01",
      state: "running",
      weeksClosed: 1,
      weeks: 4,
      plannedVnd: 700000,
      spentVnd: 800000,
      overLimitVnd: 100000,
      penaltyVnd: 50000,
    },
  ],
};

const block = (name: string) => ({
  id: "row1",
  start: "09:00",
  end: "10:00",
  name,
  type: "task" as const,
  displayType: "work" as const,
  monitored: true,
  repeatDays: [],
  locked: false,
  pendingChange: null,
  occurrence: {
    id: "t1",
    state: "done" as const,
    startsAt: "2026-12-16T02:00:00.000Z",
    endsAt: "2026-12-16T03:00:00.000Z",
    minutesLate: 5,
    routine: null,
    pomodoroIndex: null,
    pomodoroCount: null,
  },
});
const day = (date: string, name = "Write") => ({ date, dayOff: false, blocks: [block(name)] });

const TIMETABLE: ExportTimetable = {
  today: day("2026-12-16"),
  week: [14, 15, 16, 17, 18, 19, 20].map((d) => day(`2026-12-${d}`)),
  review: null,
};

function setup(opts: { token?: string | null; timetable?: () => ExportTimetable } = {}) {
  const calls: string[] = [];
  const cells = new Map<string, string[][]>();
  let created = 0;
  let clock = new Date("2026-12-16T03:00:00.000Z");
  // The client port has no read method at all: an export can only write.
  const client: SheetsClient = {
    createSpreadsheet: async (_t, p) => {
      calls.push(`create:${p.title}:${p.tabs.join("|")}`);
      return `sheet-${++created}`;
    },
    writeTab: async (_t, ref, tab, rows) => {
      calls.push(`write:${ref}:${tab}`);
      cells.set(`${ref}:${tab}`, rows);
    },
  };
  const token = opts.token === undefined ? "tok" : opts.token;
  const svc = new SheetExportService({
    client,
    store: new InMemorySheetExportStore(),
    accessToken: async () => token,
    folderId: async () => "f1",
    timetable: async () => (opts.timetable ?? (() => TIMETABLE))(),
    history: async () => HISTORY,
    labels: sheetLabels("en"),
    now: () => clock,
  });
  return {
    svc,
    calls,
    cells,
    tick: (iso: string) => {
      clock = new Date(iso);
    },
  };
}

const TABS = ["Blocks in a day", "This week", "Weekly review"];

describe("on-demand sheet export", () => {
  it("writes the timetable to one spreadsheet with three tabs", async () => {
    const { svc, calls, cells } = setup();
    const r = await svc.export("u1", "timetable");
    expect(r).toEqual({
      ok: true,
      export: {
        kind: "timetable",
        url: "https://docs.google.com/spreadsheets/d/sheet-1",
        exportedAt: "2026-12-16T03:00:00.000Z",
      },
    });
    expect(calls[0]).toBe(`create:Timetable export:${TABS.join("|")}`);
    expect(calls.slice(1)).toEqual(TABS.map((t) => `write:sheet-1:${t}`));
    expect(cells.get("sheet-1:Blocks in a day")).toContainEqual([
      "2026-12-16",
      "09:00",
      "10:00",
      "Write",
      "Task",
      "Yes",
      "Done",
      "5",
    ]);
    expect(cells.get("sheet-1:This week")).toHaveLength(1 + 7);
    expect(cells.get("sheet-1:Weekly review")?.at(-1)).toEqual(["There is no weekly review yet."]);
  });

  it("marks a day off and a day without blocks", async () => {
    const { svc, cells } = setup({
      timetable: () => ({
        ...TIMETABLE,
        today: { date: "2026-12-16", dayOff: true, blocks: [] },
      }),
    });
    await svc.export("u1", "timetable");
    expect(cells.get("sheet-1:Blocks in a day")?.at(-1)).toEqual(["2026-12-16", "Day off"]);
  });

  it("writes the review numbers", async () => {
    const { svc, cells } = setup({
      timetable: () => ({
        ...TIMETABLE,
        review: {
          firstDay: "2026-12-14",
          open: true,
          tasks: {
            planned: 7,
            completed: 5,
            carried: 1,
            open: 1,
            completedTasks: [{ id: "t1", title: "Report", day: "2026-12-14" }],
          },
          late: { count: 2 },
          focus: { minutes: 90 },
          faults: { totalPoints: 3, scaleMax: 10, cleanWeekStreak: 0 },
          spending: { spentVnd: 800000, overspentExcessVnd: 100000 },
        },
      }),
    });
    await svc.export("u1", "timetable");
    const rows = cells.get("sheet-1:Weekly review");
    expect(rows).toContainEqual(["Tasks planned", "7"]);
    expect(rows).toContainEqual(["Tasks completed", "5"]);
    expect(rows).toContainEqual(["Fault points", "3 / 10"]);
    expect(rows).toContainEqual(["Spent (VND)", "800000"]);
    expect(rows).toContainEqual(["2026-12-14", "Report"]);
  });

  it("overwrites the same spreadsheet on a second export", async () => {
    let name = "Write";
    const { svc, calls, cells, tick } = setup({
      timetable: () => ({ ...TIMETABLE, today: day("2026-12-16", name) }),
    });
    await svc.export("u1", "timetable");
    name = "Read";
    tick("2026-12-16T04:00:00.000Z");
    const r = await svc.export("u1", "timetable");
    expect(r).toMatchObject({
      export: {
        url: "https://docs.google.com/spreadsheets/d/sheet-1",
        exportedAt: "2026-12-16T04:00:00.000Z",
      },
    });
    expect(calls.filter((c) => c.startsWith("create:"))).toHaveLength(1);
    expect(cells.get("sheet-1:Blocks in a day")?.[1]?.[3]).toBe("Read");
  });

  it("creates one spreadsheet when two first exports run at the same time", async () => {
    const { svc, calls } = setup();
    await Promise.all([svc.export("u1", "timetable"), svc.export("u1", "timetable")]);
    expect(calls.filter((c) => c.startsWith("create:"))).toHaveLength(1);
  });

  it("keeps one spreadsheet per user and kind", async () => {
    const { svc, calls } = setup();
    await svc.export("u1", "timetable");
    await svc.export("u2", "timetable");
    await svc.export("u1", "history");
    expect(calls.filter((c) => c.startsWith("create:"))).toHaveLength(3);
  });

  it("reads the last export back, or null before the first one", async () => {
    const { svc } = setup();
    expect(await svc.last("u1", "timetable")).toBeNull();
    const r = await svc.export("u1", "timetable");
    if (!r.ok) throw new Error("export failed");
    expect(await svc.last("u1", "timetable")).toEqual(r.export);
    expect(await svc.last("u2", "timetable")).toBeNull();
  });

  it("retries a failed write on the same spreadsheet and reports no export until then", async () => {
    let fail = true;
    let created = 0;
    const svc = new SheetExportService({
      client: {
        createSpreadsheet: async () => `sheet-${++created}`,
        writeTab: async () => {
          if (fail) throw new Error("quota");
        },
      },
      store: new InMemorySheetExportStore(),
      accessToken: async () => "tok",
      folderId: async () => undefined,
      timetable: async () => TIMETABLE,
      history: async () => HISTORY,
      labels: sheetLabels("en"),
      now: () => new Date("2026-12-16T03:00:00.000Z"),
    });
    expect(await svc.export("u1", "timetable")).toEqual({ ok: false, reason: "export_failed" });
    expect(await svc.last("u1", "timetable")).toBeNull();
    fail = false;
    expect((await svc.export("u1", "timetable")).ok).toBe(true);
    expect(created).toBe(1);
  });

  it("writes each history export to new tabs and keeps the earlier ones", async () => {
    const { svc, calls, cells, tick } = setup();
    await svc.export("u1", "history");
    tick("2026-12-23T04:05:06.007Z");
    await svc.export("u1", "history");
    expect(calls.filter((c) => c.startsWith("create:"))).toHaveLength(1);
    expect([...cells.keys()]).toEqual([
      "sheet-1:Weeks 2026-12-16 03.00.00.000",
      "sheet-1:Cycles 2026-12-16 03.00.00.000",
      "sheet-1:Weeks 2026-12-23 04.05.06.007",
      "sheet-1:Cycles 2026-12-23 04.05.06.007",
    ]);
    expect(cells.get("sheet-1:Weeks 2026-12-16 03.00.00.000")).toContainEqual([
      "c1",
      "2",
      "2026-12-08",
      "700000",
      "800000",
      "100000",
      "50000",
    ]);
    expect(cells.get("sheet-1:Cycles 2026-12-16 03.00.00.000")).toHaveLength(2);
  });

  it("makes no Google call without a usable link", async () => {
    const { svc, calls } = setup({ token: null });
    expect(await svc.export("u1", "history")).toEqual({ ok: false, reason: "not_linked" });
    expect(calls).toEqual([]);
  });

  it("writes nothing and records nothing when the data cannot be read", async () => {
    const { svc, calls } = setup({
      timetable: () => {
        throw new ExportSourceError("schedule");
      },
    });
    expect(await svc.export("u1", "timetable")).toEqual({
      ok: false,
      reason: "source_unavailable",
    });
    expect(calls).toEqual([]);
    expect(await svc.last("u1", "timetable")).toBeNull();
  });
});

describe("sheet export routes", () => {
  const app = (svc: SheetExportService) =>
    createApp({ logLevel: "silent", uiLanguage: "en" } as never, { exporter: svc });
  const headers = { "x-user-id": "u1" };

  it("exports and reads the last export back with contract schemas", async () => {
    const { svc } = setup();
    const a = app(svc);
    const before = await a.inject({
      method: "GET",
      url: "/sync/export?kind=timetable",
      headers,
    });
    expect(LastSheetExportResponseSchema.parse(before.json())).toEqual({
      ok: true,
      data: { export: null },
    });
    const done = await a.inject({
      method: "POST",
      url: "/sync/export",
      headers,
      payload: { kind: "timetable" },
    });
    expect(done.statusCode).toBe(200);
    const body = SheetExportResponseSchema.parse(done.json());
    const after = await a.inject({ method: "GET", url: "/sync/export?kind=timetable", headers });
    expect(LastSheetExportResponseSchema.parse(after.json())).toEqual(body);
    await a.close();
  });

  it("requires a user and a known kind", async () => {
    const { svc, calls } = setup();
    const a = app(svc);
    for (const method of ["GET", "POST"] as const) {
      const url = "/sync/export?kind=x";
      const payload = method === "POST" ? { kind: "x" } : undefined;
      expect((await a.inject({ method, url, payload })).statusCode).toBe(401);
      expect((await a.inject({ method, url, payload, headers })).statusCode).toBe(400);
    }
    expect(calls).toEqual([]);
    await a.close();
  });

  it("answers 409 not_linked when there is no token", async () => {
    const { svc, calls } = setup({ token: null });
    const a = app(svc);
    const res = await a.inject({
      method: "POST",
      url: "/sync/export",
      headers,
      payload: { kind: "history" },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe("not_linked");
    expect(calls).toEqual([]);
    await a.close();
  });

  it("answers 502 export_failed without leaking the Google error", async () => {
    const svc = new SheetExportService({
      client: {
        createSpreadsheet: async () => {
          throw new Error("secret-token-in-error");
        },
        writeTab: async () => {},
      },
      store: new InMemorySheetExportStore(),
      accessToken: async () => "tok",
      folderId: async () => undefined,
      timetable: async () => TIMETABLE,
      history: async () => HISTORY,
      labels: sheetLabels("vi"),
      now: () => new Date("2026-12-16T03:00:00.000Z"),
    });
    const a = app(svc);
    const res = await a.inject({
      method: "POST",
      url: "/sync/export",
      headers,
      payload: { kind: "timetable" },
    });
    expect(res.statusCode).toBe(502);
    expect(res.json().error.code).toBe("export_failed");
    expect(res.body).not.toContain("secret-token");
    await a.close();
  });

  it("keeps the read-back setting in the registry", () => {
    expect(SETTINGS["sync.sheet_readback_enabled"]).toBeDefined();
  });
});
