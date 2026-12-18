import { describe, expect, it } from "vitest";
import {
  SheetPeriodExportRequestSchema,
  SheetPeriodExportsResponseSchema,
} from "@my-wife/contracts";
import {
  createApp,
  InMemorySheetExportStore,
  SheetExportService,
  sheetLabels,
  type ExportHistory,
  type SheetsClient,
} from "../src";

const money = { plannedVnd: 700000, spentVnd: 800000, overLimitVnd: 100000, penaltyVnd: 50000 };
const categories = [
  { categoryId: "k1", name: "Food", limitVnd: 500000, spentVnd: 450000, priority: "need" },
  { categoryId: "k2", name: "Coffee", limitVnd: 200000, spentVnd: 350000, priority: "want" },
];
const transactions = [
  {
    id: "t1",
    occurredAt: "2026-12-09T05:00:00.000Z",
    amountVnd: 60000,
    direction: "out",
    memo: "=HYPERLINK(evil)",
    categoryId: "k1",
  },
];
const HISTORY: ExportHistory = {
  weeks: [1, 2].map((weekIndex) => ({
    cycleId: "c1",
    weekIndex,
    firstDay: `2026-12-0${weekIndex}`,
    ...money,
    categories,
    transactions,
  })),
  cycles: [
    {
      cycleId: "c1",
      sequence: 1,
      firstDay: "2026-12-01",
      state: "closed",
      weeksClosed: 2,
      weeks: 2,
      ...money,
      categories,
      transactions,
    },
    {
      cycleId: "c0",
      sequence: 0,
      firstDay: "2026-11-01",
      state: "closed",
      weeksClosed: 4,
      weeks: 4,
      ...money,
    },
  ],
};

function setup(opts: { token?: string | null; fail?: boolean } = {}) {
  const calls: string[] = [];
  const cells = new Map<string, string[][]>();
  let created = 0;
  let clock = new Date("2026-12-16T03:00:00.000Z");
  const client: SheetsClient = {
    createSpreadsheet: async (_t, p) => {
      if (opts.fail) throw new Error("secret");
      calls.push(`create:${p.title}:${p.tabs.join("|")}`);
      return `sheet-${++created}`;
    },
    writeTab: async (_t, ref, tab, rows) => {
      calls.push(`write:${ref}:${tab}`);
      cells.set(`${ref}:${tab}`, rows);
    },
  };
  const svc = new SheetExportService({
    client,
    store: new InMemorySheetExportStore(),
    accessToken: async () => (opts.token === undefined ? "tok" : opts.token),
    folderId: async () => undefined,
    timetable: async () => {
      throw new Error("unused");
    },
    history: async () => HISTORY,
    labels: sheetLabels("en"),
    now: () => clock,
  });
  return { svc, calls, cells, tick: (iso: string) => (clock = new Date(iso)) };
}

describe("period export service", () => {
  it("writes summary, categories and transactions of one cycle to its own spreadsheet", async () => {
    const { svc, calls, cells } = setup();
    const r = await svc.exportPeriods("u1", { mode: "cycle", cycleId: "c1" });
    expect(r).toEqual({
      ok: true,
      periods: [
        {
          mode: "cycle",
          cycleId: "c1",
          weekIndex: null,
          url: "https://docs.google.com/spreadsheets/d/sheet-1",
          exportedAt: "2026-12-16T03:00:00.000Z",
        },
      ],
    });
    expect(calls[0]).toBe("create:Budget period export:Summary|Categories|Transactions");
    expect(cells.get("sheet-1:Categories")).toContainEqual(["Food", "need", "500000", "450000"]);
    expect(cells.get("sheet-1:Transactions")).toContainEqual([
      "2026-12-09T05:00:00.000Z",
      "out",
      "60000",
      "=HYPERLINK(evil)",
      "Food",
    ]);
    expect(cells.get("sheet-1:Summary")).toContainEqual(["Spent (VND)", "800000"]);
  });

  it("writes header-only tabs when the budget gives no categories or transactions", async () => {
    const { svc, cells } = setup();
    await svc.exportPeriods("u1", { mode: "cycle", cycleId: "c0" });
    expect(cells.get("sheet-1:Categories")).toHaveLength(1);
    expect(cells.get("sheet-1:Transactions")).toHaveLength(1);
  });

  it("exports one week", async () => {
    const { svc } = setup();
    const r = await svc.exportPeriods("u1", { mode: "week", cycleId: "c1", weekIndex: 2 });
    expect(r).toMatchObject({ ok: true, periods: [{ mode: "week", cycleId: "c1", weekIndex: 2 }] });
  });

  it("exports every listed period of a mode in one request and updates the state", async () => {
    const { svc } = setup();
    expect(await svc.exportedPeriods("u1")).toEqual([]);
    const r = await svc.exportPeriods("u1", { mode: "cycle" });
    if (!r.ok) throw new Error("failed");
    expect(r.periods.map((p) => p.cycleId)).toEqual(["c1", "c0"]);
    const state = await svc.exportedPeriods("u1");
    expect(state).toHaveLength(2);
    expect(state.every((p) => p.mode === "cycle")).toBe(true);
    expect(await svc.exportedPeriods("u2")).toEqual([]);
  });

  it("overwrites the same spreadsheet when a period is exported again", async () => {
    const { svc, calls, tick } = setup();
    await svc.exportPeriods("u1", { mode: "cycle", cycleId: "c1" });
    tick("2026-12-17T03:00:00.000Z");
    await svc.exportPeriods("u1", { mode: "cycle", cycleId: "c1" });
    expect(calls.filter((c) => c.startsWith("create:"))).toHaveLength(1);
    expect(await svc.exportedPeriods("u1")).toMatchObject([
      { exportedAt: "2026-12-17T03:00:00.000Z" },
    ]);
  });

  it("reports an unknown period, a missing link and a failed write", async () => {
    expect(await setup().svc.exportPeriods("u1", { mode: "cycle", cycleId: "nope" })).toEqual({
      ok: false,
      reason: "period_not_found",
    });
    const unlinked = setup({ token: null });
    expect(await unlinked.svc.exportPeriods("u1", { mode: "cycle" })).toEqual({
      ok: false,
      reason: "not_linked",
    });
    expect(unlinked.calls).toEqual([]);
    const failing = setup({ fail: true });
    expect(await failing.svc.exportPeriods("u1", { mode: "cycle", cycleId: "c1" })).toEqual({
      ok: false,
      reason: "export_failed",
    });
    expect(await failing.svc.exportedPeriods("u1")).toEqual([]);
  });
});

describe("period export routes", () => {
  const headers = { "x-user-id": "u1" };
  const app = (svc: SheetExportService) =>
    createApp({ logLevel: "silent", uiLanguage: "en" } as never, { exporter: svc });

  it("exports and lists with contract schemas", async () => {
    const a = app(setup().svc);
    const empty = await a.inject({ method: "GET", url: "/sync/export/periods", headers });
    expect(SheetPeriodExportsResponseSchema.parse(empty.json())).toEqual({
      ok: true,
      data: { periods: [] },
    });
    const done = await a.inject({
      method: "POST",
      url: "/sync/export/periods",
      headers,
      payload: { mode: "week" },
    });
    expect(done.statusCode).toBe(200);
    expect(SheetPeriodExportsResponseSchema.parse(done.json())).toMatchObject({
      data: { periods: [{ weekIndex: 1 }, { weekIndex: 2 }] },
    });
    const state = await a.inject({ method: "GET", url: "/sync/export/periods", headers });
    expect(SheetPeriodExportsResponseSchema.parse(state.json())).toMatchObject({
      data: { periods: [{}, {}] },
    });
    await a.close();
  });

  it("answers 401, 400, 404, 409 and 502 in the contract error shape", async () => {
    const post = async (
      a: Awaited<ReturnType<typeof app>>,
      payload: Record<string, unknown>,
      h: Record<string, string> | null = headers,
    ): Promise<{ statusCode: number; body: string; json(): { error: { code: string } } }> =>
      await a.inject({ method: "POST", url: "/sync/export/periods", headers: h ?? {}, payload });
    const a = app(setup().svc);
    expect((await post(a, { mode: "cycle" }, null)).statusCode).toBe(401);
    expect((await post(a, { mode: "year" })).statusCode).toBe(400);
    expect((await post(a, { mode: "week", cycleId: "c1" })).statusCode).toBe(400);
    const missing = await post(a, { mode: "cycle", cycleId: "nope" });
    expect([missing.statusCode, missing.json().error.code]).toEqual([404, "period_not_found"]);
    const unlinked = app(setup({ token: null }).svc);
    expect((await post(unlinked, { mode: "cycle" })).statusCode).toBe(409);
    const failing = app(setup({ fail: true }).svc);
    const res = await post(failing, { mode: "cycle" });
    expect([res.statusCode, res.json().error.code]).toEqual([502, "export_failed"]);
    expect(res.body).not.toContain("secret");
    expect((await a.inject({ method: "GET", url: "/sync/export/periods" })).statusCode).toBe(401);
  });
});

describe("period export request schema", () => {
  it.each([
    [{ mode: "cycle" }, true],
    [{ mode: "cycle", cycleId: "c1" }, true],
    [{ mode: "cycle", cycleId: "c1", weekIndex: 1 }, false],
    [{ mode: "week" }, true],
    [{ mode: "week", cycleId: "c1", weekIndex: 1 }, true],
    [{ mode: "week", cycleId: "c1" }, false],
    [{ mode: "week", weekIndex: 1 }, false],
    [{ mode: "week", cycleId: "c1", weekIndex: 0 }, false],
  ])("%j -> %s", (input, ok) => {
    expect(SheetPeriodExportRequestSchema.safeParse(input).success).toBe(ok);
  });
});
