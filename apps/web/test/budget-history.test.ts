import type {
  CycleSummary,
  HistoryCategory,
  SheetPeriodExport,
  WeekSummary,
} from "@my-wife/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { BudgetHistoryView, type BudgetHistoryViewProps } from "../components/budget-history-view";
import {
  exportErrorKey,
  exportPeriod,
  exportUrls,
  historyRows,
  historyTabUrl,
  leftOverVnd,
  loadHistory,
  loadPeriodExports,
  parseHistoryMode,
  periodKey,
  type HistoryRow,
} from "../lib/budget-history";
import { budgetTabUrl } from "../lib/budget-transactions";
import en from "../locales/en.json";
import vi from "../locales/vi.json";

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const CYCLE_3 = "c3000000-0000-4000-8000-000000000003";
const CYCLE_4 = "c4000000-0000-4000-8000-000000000004";

const categories: HistoryCategory[] = [
  { categoryId: "k1", name: "Food", priority: "need", limitVnd: 800_000, spentVnd: 400_000 },
  { categoryId: "k2", name: "Coffee", priority: "want", limitVnd: 400_000, spentVnd: 400_000 },
];
const cycle = (over: Partial<CycleSummary> = {}): CycleSummary => ({
  cycleId: CYCLE_3,
  sequence: 3,
  firstDay: "2026-10-19",
  lastDay: "2026-11-15",
  state: "closed",
  trial: false,
  weeks: 4,
  weeksClosed: 4,
  cleanWeeks: 2,
  plannedVnd: 10_000_000,
  spentVnd: 9_240_000,
  overLimitVnd: 0,
  penaltyVnd: 999,
  faultPoints: 10,
  faultPenaltyVnd: 150_000,
  categories,
  ...over,
});
const week = (over: Partial<WeekSummary> = {}): WeekSummary => ({
  cycleId: CYCLE_3,
  cycleSequence: 3,
  weekIndex: 4,
  firstDay: "2026-11-09",
  plannedVnd: 2_500_000,
  spentVnd: 2_380_000,
  overLimitVnd: 0,
  penaltyVnd: 999,
  faultPoints: 0,
  faultPenaltyVnd: 0,
  categories,
  ...over,
});

describe("history mode and address", () => {
  it("reads ?mode= with the cycle as the default", () => {
    expect(parseHistoryMode("week")).toBe("week");
    expect(parseHistoryMode("cycle")).toBe("cycle");
    expect(parseHistoryMode(undefined)).toBe("cycle");
    expect(parseHistoryMode("nope")).toBe("cycle");
    expect(historyTabUrl("week")).toBe("/budget?tab=history&mode=week");
    expect(budgetTabUrl("history", "day", "week")).toBe("/budget?tab=history&mode=week");
    expect(budgetTabUrl("history", "day")).toBe("/budget?tab=history&mode=cycle");
  });
});

describe("historyRows", () => {
  it("titles a cycle with its sequence and dates, and a closed cycle with its clean weeks", () => {
    const [row] = historyRows("cycle", [cycle()], null);
    expect(row).toMatchObject({
      titleKey: "budget.history.cycle.title",
      titleParams: { sequence: 3, from: "19/10", to: "15/11" },
      subKey: "budget.history.cycle.sub",
      subParams: { date: "15/11", weeks: 2 },
      plannedVnd: 10_000_000,
      spentVnd: 9_240_000,
      penaltyVnd: 150_000,
    });
  });

  it("uses the fault penalty and never the over-limit deduction", () => {
    const [c] = historyRows("cycle", [cycle({ faultPenaltyVnd: 0, penaltyVnd: 70_000 })], null);
    expect(c?.penaltyVnd).toBe(0);
    const [w] = historyRows("week", [week({ faultPenaltyVnd: 50_000, penaltyVnd: 70_000 })], null);
    expect(w?.penaltyVnd).toBe(50_000);
  });

  it("uses the singular line for one clean week and one fault point", () => {
    expect(historyRows("cycle", [cycle({ cleanWeeks: 1 })], null)[0]?.subKey).toBe(
      "budget.history.cycle.sub_one",
    );
    expect(historyRows("week", [week({ faultPoints: 1 })], null)[0]?.subKey).toBe(
      "budget.history.week.sub_faults_one",
    );
  });

  it("replaces the clean weeks of a trial cycle with trial mode", () => {
    const [row] = historyRows("cycle", [cycle({ trial: true })], null);
    expect(row?.subKey).toBe("budget.history.cycle.sub_trial");
  });

  it("names a week of the current cycle 'this cycle' and others by sequence", () => {
    const rows = historyRows(
      "week",
      [
        week({ cycleId: CYCLE_4, cycleSequence: 4, weekIndex: 1, firstDay: "2026-11-16" }),
        week(),
        week({ weekIndex: 2, firstDay: "2026-10-26", faultPoints: 4 }),
      ],
      CYCLE_4,
    );
    expect(rows[0]).toMatchObject({
      titleKey: "budget.history.week.title_current",
      titleParams: { week: 1, from: "16", to: "22/11" },
      subKey: "budget.history.week.sub_clean",
    });
    expect(rows[1]).toMatchObject({
      titleKey: "budget.history.week.title",
      titleParams: { week: 4, sequence: 3, from: "09", to: "15/11" },
    });
    // A week across two months keeps both months.
    expect(rows[2]?.titleParams).toMatchObject({ from: "26/10", to: "01/11" });
    expect(rows[2]).toMatchObject({
      subKey: "budget.history.week.sub_faults",
      subParams: { points: 4 },
    });
  });

  it.each([
    { neutral: true, faultPoints: 0, sub: "sub_special" },
    { neutral: true, faultPoints: 1, sub: "sub_special_faults_one" },
    { neutral: true, faultPoints: 4, sub: "sub_special_faults" },
    { neutral: false, faultPoints: 0, sub: "sub_clean" },
    { neutral: false, faultPoints: 1, sub: "sub_faults_one" },
    { neutral: false, faultPoints: 4, sub: "sub_faults" },
    { neutral: undefined, faultPoints: 0, sub: "sub_clean" },
    { neutral: undefined, faultPoints: 1, sub: "sub_faults_one" },
    { neutral: undefined, faultPoints: 4, sub: "sub_faults" },
  ])(
    "labels a week with neutral=$neutral and $faultPoints points as $sub",
    ({ neutral, faultPoints, sub }) => {
      const [row] = historyRows("week", [week({ neutral, faultPoints })], null);
      expect(row).toMatchObject({
        subKey: `budget.history.week.${sub}`,
        subParams: { points: faultPoints },
      });
    },
  );

  it.each([
    {
      locale: "vi" as const,
      lines: [
        "Đã đóng · chế độ đặc biệt",
        "Đã đóng · chế độ đặc biệt · 1 điểm lỗi",
        "Đã đóng · chế độ đặc biệt · 4 điểm lỗi",
      ],
    },
    {
      locale: "en" as const,
      lines: [
        "Closed · special mode",
        "Closed · special mode · 1 fault point",
        "Closed · special mode · 4 fault points",
      ],
    },
  ])("words a special-mode week in $locale", ({ locale, lines }) => {
    [0, 1, 4].forEach((faultPoints, i) => {
      const rows = historyRows("week", [week({ neutral: true, faultPoints })], null);
      const t = text(render({ locale, mode: "week", rows }));
      expect(t).toContain(`${lines[i]} `);
      expect(t).not.toContain(locale === "vi" ? "tuần sạch" : "clean week");
    });
  });

  it("falls back to the sequence when the current cycle is not known", () => {
    const [row] = historyRows("week", [week()], null);
    expect(row?.titleKey).toBe("budget.history.week.title");
  });

  it("keys a cycle and a week apart, and keeps the plan order of categories", () => {
    expect(periodKey("cycle", CYCLE_3, null)).toBe(`cycle:${CYCLE_3}`);
    expect(periodKey("week", CYCLE_3, 2)).toBe(`week:${CYCLE_3}:2`);
    const [row] = historyRows("cycle", [cycle()], null);
    expect(row?.categories.map((c) => c.name)).toEqual(["Food", "Coffee"]);
  });

  it("subtracts the spending from the budget and may go negative", () => {
    expect(leftOverVnd({ plannedVnd: 10, spentVnd: 4 })).toBe(6);
    expect(leftOverVnd({ plannedVnd: 10, spentVnd: 13 })).toBe(-3);
  });
});

describe("loadHistory", () => {
  const page = (items: unknown[], total: number, p = 1) =>
    json(200, { ok: true, data: { items, page: p, pageSize: 100, total } });

  it("reads the cycles route and returns the rows", async () => {
    const urls: string[] = [];
    const res = await loadHistory("cycle", async (url) => {
      urls.push(url);
      return page([cycle()], 1);
    });
    expect(urls).toEqual(["/api/budget/history/cycles?page=1&pageSize=100"]);
    expect(res).toMatchObject({ status: "ready", items: [{ sequence: 3 }] });
  });

  it("reads further pages until every period is listed", async () => {
    const urls: string[] = [];
    const res = await loadHistory("week", async (url) => {
      urls.push(url);
      const p = Number(/page=(\d+)/.exec(url)?.[1]);
      const count = p === 1 ? 100 : 50;
      return page(
        Array.from({ length: count }, (_, i) => week({ weekIndex: p * 1000 + i + 1 })),
        150,
        p,
      );
    });
    expect(urls).toEqual([
      "/api/budget/history/weeks?page=1&pageSize=100",
      "/api/budget/history/weeks?page=2&pageSize=100",
    ]);
    expect(res.status === "ready" && res.items.length).toBe(150);
  });

  it("is empty when there is no closed period or no cycle", async () => {
    expect(await loadHistory("cycle", async () => page([], 0))).toEqual({ status: "empty" });
    expect(
      await loadHistory("cycle", async () =>
        json(404, { ok: false, error: { code: "budget.cycle_not_found" } }),
      ),
    ).toEqual({ status: "empty" });
  });

  it("is an error for a failed route, a bad body or a network failure", async () => {
    expect(
      await loadHistory("cycle", async () =>
        json(502, { ok: false, error: { code: "source_unavailable" } }),
      ),
    ).toEqual({ status: "error" });
    expect(await loadHistory("cycle", async () => json(200, { nope: 1 }))).toEqual({
      status: "error",
    });
    expect(
      await loadHistory("week", async () => {
        throw new Error("down");
      }),
    ).toEqual({ status: "error" });
  });
});

describe("exports", () => {
  const exported = {
    mode: "week",
    cycleId: CYCLE_3,
    weekIndex: 4,
    url: "https://docs.example.test/sheet/1",
    exportedAt: "2026-12-18T01:00:00.000Z",
  } satisfies SheetPeriodExport;

  it("reads the exported periods; a failed read is an empty list", async () => {
    const urls: string[] = [];
    const ok = await loadPeriodExports(async (url) => {
      urls.push(url);
      return json(200, { ok: true, data: { periods: [exported] } });
    });
    expect(urls).toEqual(["/api/sync/export/periods"]);
    expect(ok).toEqual([exported]);
    expect(await loadPeriodExports(async () => json(500, {}))).toEqual([]);
  });

  it("links only https spreadsheet addresses", () => {
    const urls = exportUrls([
      exported,
      { ...exported, weekIndex: 3, url: "javascript:alert(1)" },
      { ...exported, weekIndex: 2, url: "http://docs.example.test/sheet/2" },
    ]);
    expect(urls).toEqual({
      [periodKey("week", CYCLE_3, 4)]: "https://docs.example.test/sheet/1",
    });
  });

  it("posts one period, or the mode alone for every listed period", async () => {
    const bodies: unknown[] = [];
    const fetcher = async (_url: string, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return json(200, { ok: true, data: { periods: [exported] } });
    };
    expect(await exportPeriod({ mode: "cycle", cycleId: CYCLE_3 }, fetcher)).toEqual({ ok: true });
    expect(await exportPeriod({ mode: "week", cycleId: CYCLE_3, weekIndex: 4 }, fetcher)).toEqual({
      ok: true,
    });
    expect(await exportPeriod({ mode: "cycle" }, fetcher)).toEqual({ ok: true });
    expect(bodies).toEqual([
      { mode: "cycle", cycleId: CYCLE_3 },
      { mode: "week", cycleId: CYCLE_3, weekIndex: 4 },
      { mode: "cycle" },
    ]);
  });

  it("maps each refusal to its own locale line", async () => {
    for (const code of ["not_linked", "source_unavailable", "export_failed", "period_not_found"]) {
      const res = await exportPeriod({ mode: "cycle" }, async () =>
        json(409, { ok: false, error: { code } }),
      );
      expect(res).toEqual({ ok: false, errorKey: `budget.history.error.${code}` });
    }
    expect(exportErrorKey("whatever")).toBe("budget.history.error.generic");
    expect(
      await exportPeriod({ mode: "cycle" }, async () => {
        throw new Error("down");
      }),
    ).toEqual({ ok: false, errorKey: "budget.history.error.generic" });
  });
});

const rowsOf = (mode: "cycle" | "week" = "cycle"): HistoryRow[] =>
  mode === "cycle"
    ? historyRows(
        "cycle",
        [
          cycle(),
          cycle({
            cycleId: CYCLE_4,
            sequence: 2,
            plannedVnd: 1_000,
            spentVnd: 1_500,
            faultPenaltyVnd: 0,
          }),
        ],
        null,
      )
    : historyRows("week", [week()], null);

const props = (over: Partial<BudgetHistoryViewProps> = {}): BudgetHistoryViewProps => ({
  locale: "en",
  status: "ready",
  mode: "cycle",
  rows: rowsOf(),
  exports: {},
  link: "ready",
  openKeys: [],
  busyKey: null,
  errorKey: null,
  onMode: () => undefined,
  onRetry: () => undefined,
  onToggle: () => undefined,
  onExport: () => undefined,
  onExportAll: () => undefined,
  ...over,
});
const render = (over: Partial<BudgetHistoryViewProps> = {}) =>
  renderToStaticMarkup(createElement(BudgetHistoryView, props(over)));
const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

describe("BudgetHistoryView", () => {
  it("draws the header, the help line and a bounded list with its own scroll area", () => {
    const html = render();
    const t = text(html);
    expect(t).toContain("Budget history");
    expect(t).toContain(en["budget.history.help"]);
    expect(html).toContain('aria-label="View by"');
    expect(html).toMatch(/aria-pressed="true"[^>]*>By cycle</);
    expect(html).toContain('aria-pressed="false"');
    expect(html).toContain('aria-label="Past periods, scroll to see more"');
    expect(html).toContain('tabindex="0"');
    expect(html).toContain("max-height:420px");
    expect(t).toContain("Export all to Google Sheets");
  });

  it("shows title, sub-line and four figures per row, with a negative left over in late colour", () => {
    const t = text(render());
    expect(t).toContain("Cycle 3 · 19/10 – 15/11");
    expect(t).toContain("Closed 15/11 · 2 clean weeks");
    for (const label of ["Budget", "Spent", "Left over", "Penalties"]) expect(t).toContain(label);
    expect(t).toContain("10.000.000 ₫");
    expect(t).toContain("9.240.000 ₫");
    expect(t).toContain("760.000 ₫");
    expect(t).toContain("150.000 ₫");
    expect(t).toContain("−500 ₫");
    expect(render()).toContain("budget-history-left-late");
  });

  it("offers View details and Export per row, and the link once exported", () => {
    const key = rowsOf()[0]!.key;
    const html = render({
      openKeys: [key],
      exports: { [key]: "https://docs.example.test/sheet/1" },
    });
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain('aria-expanded="false"');
    expect(text(html)).toContain("Hide details");
    expect(text(html)).toContain("View details");
    expect(html).toContain('href="https://docs.example.test/sheet/1"');
    expect(text(html)).toContain("Exported · open spreadsheet");
    expect(text(html)).toContain("Export to Google Sheets");
  });

  it("draws one tile per category of an opened row, gold bar for a want", () => {
    const html = render({ openKeys: [rowsOf()[0]!.key] });
    const t = text(html);
    expect(t).toContain("Food");
    expect(t).toContain("400.000 / 800.000 ₫");
    expect(t).toContain("400.000 / 400.000 ₫");
    expect(html).toContain("budget-fill budget-fill-want");
    expect(html).toContain("budget-history-tiles");
  });

  it("reads All exported once every listed period is exported", () => {
    const exports = Object.fromEntries(rowsOf().map((r) => [r.key, "https://x.example.test/s"]));
    const t = text(render({ exports }));
    expect(t).toContain("All exported");
    expect(t).not.toContain("Export all to Google Sheets");
  });

  it("names the mode in the week list and in Vietnamese", () => {
    const week = text(render({ mode: "week", rows: rowsOf("week") }));
    expect(week).toContain("Week 4 of cycle 3 · 09 – 15/11");
    expect(week).toContain("Closed · clean week");
    const vn = text(render({ locale: "vi" }));
    expect(vn).toContain("Lịch sử ngân sách");
    expect(vn).toContain("Đã đóng ngày 15/11 · 2 tuần sạch");
    expect(vn).toContain("Xuất tất cả lên Google Sheets");
  });

  it("shows loading, empty and error states, the error with a retry", () => {
    expect(render({ status: "loading" })).toContain(en["budget.history.loading"]);
    expect(render({ status: "empty", rows: [] })).toContain(en["budget.history.empty"]);
    const error = render({ status: "error", rows: [] });
    expect(error).toContain(en["budget.history.error"]);
    expect(error).toContain(en["budget.history.retry"]);
  });

  it("explains an unlinked Google account and disables the exports", () => {
    const html = render({ link: "not_linked" });
    expect(text(html)).toContain(en["budget.history.not_linked"]);
    expect(html).toContain('href="/schedule/calendar"');
    expect(html).toMatch(/disabled=""[^>]*>Export to Google Sheets/);
  });

  it("shows an export refusal as an alert", () => {
    const html = render({ errorKey: "budget.history.error.export_failed" });
    expect(html).toContain('role="alert"');
    expect(text(html)).toContain(en["budget.history.error.export_failed"]);
  });
});

describe("locale files", () => {
  it("has every budget.history key in both languages", () => {
    const keys = Object.keys(en).filter((k) => k.startsWith("budget.history."));
    expect(keys.length).toBeGreaterThan(30);
    for (const key of keys) {
      expect((vi as Record<string, string>)[key], key).toBeTruthy();
    }
    const viKeys = Object.keys(vi).filter((k) => k.startsWith("budget.history."));
    expect(viKeys.sort()).toEqual(keys.sort());
  });
});
