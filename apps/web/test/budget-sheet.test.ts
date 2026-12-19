import {
  BudgetSheetAccountsResponseSchema,
  BudgetSheetResponseSchema,
  CategoryWriteRequestSchema,
  CycleWriteRequestSchema,
} from "@my-wife/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import en from "../locales/en.json";
import vi_ from "../locales/vi.json";
import {
  BudgetSheetView,
  TextField,
  type BudgetSheetViewProps,
} from "../components/budget-sheet-view";
import {
  accountOptions,
  categoryLines,
  createWriteQueue,
  cycleRange,
  loadChecks,
  loadSheet,
  nextCycleRange,
  openNextSheet,
  readSheet,
  parseSheetQuery,
  problemMessage,
  totals,
  weekRange,
  writeCategory,
  writeCycle,
  type PlanProblem,
  type SheetData,
} from "../lib/budget-sheet";
import { showsCompanion } from "../lib/companion";
import { translate } from "../lib/i18n";
import { areaForRoute } from "../lib/nav";

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const refusal = (status: number, code: string) => json(status, { ok: false, error: { code } });

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const SPEND = id(1);
const BILLS = id(2);

const cycle = (over: Partial<SheetData["cycle"]> = {}): SheetData["cycle"] => ({
  id: id(9),
  state: "draft",
  firstDay: "2026-11-16",
  lastDay: "2026-12-13",
  weeks: 4,
  weekIndex: null,
  totalVnd: 10_000_000,
  weekSplit: "even",
  weekLimitsVnd: [2_500_000, 2_500_000, 2_500_000, 2_500_000],
  ...over,
});

const row = (n: number, name: string, amount: number, account: string, priority = "need") => ({
  entityId: id(100 + n),
  cells: Object.entries({
    name,
    shortCode: `C${n}`,
    priority,
    kind: "variable",
    cycleLimitVnd: amount,
    bankAccountId: account,
    account: "x",
  }).map(([field, value]) => ({ field, value, editable: true })),
});

const account = (
  entityId: string,
  name: string,
  bin: string,
  amount: number,
  kind = "spending",
) => ({
  entityId,
  cells: [
    { field: "kind", value: kind, editable: false },
    { field: "name", value: name, editable: false },
    { field: "bankBin", value: bin, editable: false },
  ],
  categories: [],
  cycleAmountVnd: amount,
});

const data = (over: Partial<SheetData> = {}): SheetData => ({
  cycle: cycle(),
  readOnly: false,
  fixedCostsNote: null,
  categories: [row(1, "Food", 7_600_000, SPEND), row(2, "Housing", 2_400_000, BILLS, "want")],
  accounts: [
    account(SPEND, "Spending account", "970436", 7_600_000),
    account(BILLS, "Bills account", "970400", 2_400_000),
  ],
  ...over,
});

const running = () => data({ cycle: cycle({ state: "running", weekIndex: 2 }) });

const sheetBody = (d: SheetData) => ({
  ok: true,
  data: {
    cycle: d.cycle,
    readOnly: d.readOnly,
    fixedCostsNote: d.fixedCostsNote,
    tabs: { categories: d.categories },
  },
});
const accountsBody = (d: SheetData) => ({
  ok: true,
  data: {
    cycle: { id: d.cycle.id, state: d.cycle.state, firstDay: d.cycle.firstDay },
    readOnly: d.readOnly,
    fixedCostsNote: d.fixedCostsNote,
    tabs: { accounts: d.accounts },
  },
});

const gateway = (d: SheetData) =>
  vi.fn(async (url: string, _init?: RequestInit) =>
    json(200, url.includes("tab=accounts") ? accountsBody(d) : sheetBody(d)),
  );

const base: BudgetSheetViewProps = {
  locale: "en",
  status: "ready",
  tab: "cycle",
  cycle: "current",
  current: { firstDay: "2026-11-16", weeks: 4 },
  data: data(),
  problems: [],
  openRows: new Set(),
  revisions: {},
  busy: false,
  note: null,
  errorKey: null,
  onTab: () => {},
  onCycle: () => {},
  onToggleRow: () => {},
  onCycleWrite: () => {},
  onCategoryWrite: () => {},
  onRetry: () => {},
};
const render = (over: Partial<BudgetSheetViewProps> = {}) =>
  renderToStaticMarkup(createElement(BudgetSheetView, { ...base, ...over })).replace(
    /&#x27;/g,
    "'",
  );
const count = (html: string, needle: string) => html.split(needle).length - 1;

describe("sheet reads", () => {
  it("has bodies that match the contract", () => {
    expect(BudgetSheetResponseSchema.safeParse(sheetBody(data())).success).toBe(true);
    expect(BudgetSheetAccountsResponseSchema.safeParse(accountsBody(data())).success).toBe(true);
  });
  it("reads the sheet and the accounts of the chosen cycle", async () => {
    const doFetch = gateway(data());
    expect((await loadSheet("current", doFetch)).status).toBe("ready");
    await loadSheet("next", doFetch);
    expect(doFetch.mock.calls.map((c) => c[0])).toEqual([
      "/api/budget/sheet",
      "/api/budget/sheet?tab=accounts",
      "/api/budget/sheet?cycle=next",
      "/api/budget/sheet?tab=accounts&cycle=next",
    ]);
  });
  it("tells empty, undrafted and failed reads apart", async () => {
    const all = (status: number, code: string) => async () => refusal(status, code);
    expect(await loadSheet("current", all(404, "budget.cycle_not_found"))).toEqual({
      status: "empty",
    });
    expect(await loadSheet("next", all(404, "budget.no_next_draft"))).toEqual({
      status: "no_next",
    });
    expect((await loadSheet("current", all(500, "x"))).status).toBe("error");
    expect((await loadSheet("current", async () => json(200, {}))).status).toBe("error");
  });
  /** A budget service with no next draft, which refuses every read of one with a 404. */
  const undrafted = (post = 200) => {
    const calls: string[] = [];
    let drafted = false;
    const doFetch = async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? "GET"} ${url}`);
      if (init?.method === "POST") {
        if (post !== 200) return refusal(post, "x");
        drafted = true;
        return json(200, { ok: true, data: {} });
      }
      if (!drafted) return refusal(404, "budget.no_next_draft");
      return gateway(data())(url);
    };
    return { calls, doFetch };
  };
  const ready = (state: SheetData["cycle"]["state"]) =>
    ({ status: "ready", data: data({ cycle: cycle({ state }) }) }) as const;

  it.each(["running", "closing", "closed"] as const)(
    "drafts the next cycle of a %s one before it reads it, so that no read fails",
    async (state) => {
      const { calls, doFetch } = undrafted();
      expect((await openNextSheet(ready(state), doFetch)).status).toBe("ready");
      expect(calls).toEqual([
        "POST /api/budget/cycles/next-draft",
        "GET /api/budget/sheet?cycle=next",
        "GET /api/budget/sheet?tab=accounts&cycle=next",
      ]);
    },
  );
  it.each(["draft", "awaiting_funds"] as const)(
    "asks for nothing while the current cycle is %s, which cannot have a next draft",
    async (state) => {
      const { calls, doFetch } = undrafted(409);
      expect(await openNextSheet(ready(state), doFetch)).toEqual({ status: "no_next" });
      expect(calls).toEqual([]);
    },
  );
  it.each(["empty", "error"] as const)(
    "asks for nothing when the current cycle reads as %s",
    async (status) => {
      const { calls, doFetch } = undrafted();
      expect(await openNextSheet({ status }, doFetch)).toEqual({ status });
      expect(calls).toEqual([]);
    },
  );
  it("says the next cycle is not drafted when the draft is refused", async () => {
    const { doFetch } = undrafted(409);
    expect(await openNextSheet(ready("running"), doFetch)).toEqual({ status: "no_next" });
  });
  it("shows a stored draft when drafting fails, and an error when there is none", async () => {
    expect((await openNextSheet(ready("running"), undrafted(500).doFetch)).status).toBe("error");
    const stored = async (url: string, init?: RequestInit) =>
      init?.method === "POST" ? refusal(500, "x") : gateway(data())(url);
    expect((await openNextSheet(ready("running"), stored)).status).toBe("ready");
  });
  it("reads the problem list of the checks route of the chosen cycle", async () => {
    const doFetch = vi.fn(async (_url: string) =>
      json(200, { ok: true, data: { ok: true, problems: [] } }),
    );
    expect(await loadChecks("current", doFetch)).toEqual([]);
    expect(await loadChecks("next", doFetch)).toEqual([]);
    expect(doFetch.mock.calls.map((c) => c[0])).toEqual([
      "/api/budget/plan/checks",
      "/api/budget/plan/checks?cycle=next",
    ]);
    expect(await loadChecks("current", async () => json(500, {}))).toBeNull();
    expect(await loadChecks("next", async () => refusal(404, "budget.no_next_draft"))).toBeNull();
  });
  it("drafts the next cycle before it reads that draft's checks", async () => {
    const calls: string[] = [];
    let drafted = false;
    const doFetch = async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? "GET"} ${url}`);
      if (init?.method === "POST") {
        drafted = true;
        return json(200, { ok: true, data: {} });
      }
      if (url.includes("plan/checks")) {
        return drafted
          ? json(200, { ok: true, data: { ok: true, problems: [] } })
          : refusal(404, "budget.no_next_draft");
      }
      if (url.includes("cycle=next") && !drafted) return refusal(404, "budget.no_next_draft");
      return gateway(url.includes("cycle=next") ? data() : running())(url);
    };
    const read = await readSheet("next", doFetch);
    expect(read.now.status).toBe("ready");
    expect(read.shown.status).toBe("ready");
    expect(read.problems).toEqual([]);
    const drafting = calls.indexOf("POST /api/budget/cycles/next-draft");
    expect(drafting).toBeGreaterThan(-1);
    for (const url of ["sheet?cycle=next", "plan/checks?cycle=next"]) {
      expect(calls.indexOf(`GET /api/budget/${url}`)).toBeGreaterThan(drafting);
    }
    expect(calls).not.toContain("GET /api/budget/plan/checks");
  });
  it("reads the current cycle without drafting anything", async () => {
    const calls: string[] = [];
    const doFetch = async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? "GET"} ${url}`);
      return url.includes("plan/checks")
        ? json(200, { ok: true, data: { ok: true, problems: [] } })
        : gateway(running())(url);
    };
    const read = await readSheet("current", doFetch);
    expect(read.shown).toBe(read.now);
    expect(read.problems).toEqual([]);
    expect(calls.sort()).toEqual([
      "GET /api/budget/plan/checks",
      "GET /api/budget/sheet",
      "GET /api/budget/sheet?tab=accounts",
    ]);
  });
  it("falls back to the default tab and cycle", () => {
    expect(parseSheetQuery("rules", "next")).toEqual({ tab: "rules", cycle: "next" });
    expect(parseSheetQuery("ledger", undefined)).toEqual({ tab: "cycle", cycle: "current" });
  });
});

describe("derived values", () => {
  it.each([
    ["16/11 – 13/12", cycleRange("2026-11-16", 4)],
    ["14/12 – 10/01", nextCycleRange("2026-11-16", 4)],
    ["16 – 22/11", weekRange("2026-11-16", 1)],
    ["30/11 – 06/12", weekRange("2026-11-16", 3)],
  ])("formats %s", (expected, got) => {
    expect(got).toBe(expected);
  });
  it("sums weeks, categories and accounts against the total", () => {
    expect(totals(data())).toMatchObject({
      weeksOk: true,
      categoriesOk: true,
      accountsOk: true,
      unassigned: 0,
    });
    expect(totals(data({ categories: [row(1, "Food", 0, "")] }))).toMatchObject({
      categoriesOk: false,
      accountsOk: false,
      unassigned: 1,
    });
  });
  it("accepts 0 on a category of the penalty savings account only", () => {
    const TP = id(3);
    const accounts = [...data().accounts, account(TP, "Penalties", "970400", 0, "penalty_savings")];
    const categories = [...data().categories, row(3, "Penalties", 0, TP)];
    expect(totals(data({ accounts, categories })).categoriesOk).toBe(true);
    const empty = [...data().categories, row(3, "Gifts", 0, SPEND)];
    expect(totals(data({ categories: empty })).categoriesOk).toBe(false);
  });
  it("names the bank of a listed BIN only", () => {
    expect(accountOptions(data()).map((o) => o.label)).toEqual([
      "Spending account · Vietcombank",
      "Bills account",
    ]);
    expect(categoryLines(data({ accounts: [] }))[0]!.accountId).toBe("");
  });
  it.each([
    ["categories_sum_mismatch", { expectedVnd: 100, actualVnd: 40 }, "Left: 60 ₫ of the total"],
    [
      "categories_sum_mismatch",
      { expectedVnd: 100, actualVnd: 140 },
      "exceed the total budget by 40",
    ],
    ["week_limit_zero", { week: 3 }, "Week 3 has no limit"],
    ["category_without_account", { category: "Food" }, "“Food” has no managing account"],
    ["category_amount_zero", { category: "" }, "Category “unnamed” has no amount"],
    ["bank_account_missing", {}, "No bank accounts yet."],
    ["penalty_savings_account_missing", {}, "no “Penalty savings” account"],
    ["account_mail_unconfirmed", { account: "Bills" }, "“Bills” has no bank email set up"],
    ["penalty_tiers_missing", {}, "no penalty tier yet"],
    ["penalty_tier_points_invalid", { tier: 1 }, "tier 1: fault points must be 1 or more"],
    ["penalty_tier_amount_invalid", { tier: 2 }, "tier 2: the penalty must be greater than 0"],
    [
      "penalty_tier_points_not_ascending",
      { tier: 3, previous: 2 },
      "tier 3 must have more points than tier 2",
    ],
    [
      "penalty_tier_amount_descending",
      { tier: 3, previous: 2 },
      "tier 3 must not penalise less than tier 2",
    ],
    ["weekly_cap_zero", {}, "cap must be greater than 0"],
    ["reward_streak_invalid", {}, "must be at least 1 day"],
    ["reward_amount_zero", {}, "reward unlocked must be greater than 0"],
    ["penalty_savings_unlock_missing", {}, "opening the penalty savings fund is missing"],
  ] as const)("words the problem %s", (code, params, expected) => {
    const problem: PlanProblem = {
      code,
      messageKey: `budget.plan_check.${code}`,
      params,
      link: { tab: "categories", entityId: null, field: "x" },
    };
    const message = problemMessage(problem, 4);
    expect(translate("en", message.key, message.params)).toContain(expected);
  });
});

describe("writes", () => {
  const applied = (stored: unknown, capped: boolean, d = data()) =>
    vi.fn(async (_url: string, _init?: RequestInit) =>
      json(200, {
        ok: true,
        data: { stored, capped, requested: stored, cycle: d.cycle, rows: d.categories },
      }),
    );
  const before = { totalVnd: 10_000_000, rows: categoryLines(data()), locale: "en" as const };

  it("says what was kept when a week limit is capped, counting later weeks too", async () => {
    const weekLimitsVnd = [1_000_000, 3_000_000, 2_000_000, 4_000_000];
    const doFetch = applied(3_000_000, true, data({ cycle: cycle({ weekLimitsVnd }) }));
    const req = { field: "weekLimitVnd", weekIndex: 2, value: 9_000_000 } as const;
    expect(CycleWriteRequestSchema.safeParse(req).success).toBe(true);
    const out = await writeCycle(req, "current", cycle(), doFetch);
    expect(doFetch.mock.calls[0]![0]).toBe("/api/budget/sheet/cycle");
    expect(render({ note: out.note })).toContain(
      "I kept week 2 at 3.000.000 ₫ because the other three weeks already take 7.000.000 ₫ of the total 10.000.000 ₫.",
    );
    expect(out.note!.params).toMatchObject({ others: 3 });
  });
  it("says how much moved to the last week of the next cycle", async () => {
    const doFetch = applied(3_000_000, false);
    const out = await writeCycle({ field: "moveRest", weekIndex: 4 }, "next", cycle(), doFetch);
    expect(doFetch.mock.calls[0]![0]).toBe("/api/budget/sheet/cycle?cycle=next");
    expect(out.note!.params).toEqual({ amount: "500.000 ₫", week: 4 });
  });
  it("notes a capped amount, a spread and an added row", async () => {
    const set = {
      action: "set",
      entityId: id(101),
      field: "cycleLimitVnd",
      value: 9_000_000,
    } as const;
    expect(CategoryWriteRequestSchema.safeParse(set).success).toBe(true);
    const capped = await writeCategory(set, "current", before, applied(7_600_000, true));
    expect(capped.note!.params).toMatchObject({ name: "Food", taken: "2.400.000 ₫" });
    const spread = await writeCategory(
      { action: "spreadRemaining" },
      "current",
      before,
      applied(500_000, false),
    );
    expect(spread.note!.params).toEqual({ amount: "500.000 ₫", count: 2 });
    const added = await writeCategory({ action: "add" }, "current", before, applied(id(7), false));
    expect(added.addedId).toBe(id(7));
  });
  it("sends the user's locale with an added category, for its default name", async () => {
    const doFetch = applied(id(7), false);
    const vietnamese = { ...before, locale: "vi" as const };
    await writeCategory({ action: "add" }, "current", vietnamese, doFetch);
    await writeCategory({ action: "add" }, "next", before, doFetch);
    await writeCategory({ action: "spreadRemaining" }, "next", before, doFetch);
    expect(doFetch.mock.calls.map((c) => c[0])).toEqual([
      "/api/budget/sheet/categories?locale=vi",
      "/api/budget/sheet/categories?cycle=next&locale=en",
      "/api/budget/sheet/categories?cycle=next",
    ]);
  });
  it.each([
    ["budget.locked_cell", "budget.sheet.error.locked_cell"],
    ["budget.category_in_use", "budget.sheet.error.category_in_use"],
    ["something_else", "budget.sheet.error.save"],
  ])("maps the refusal %s", async (code, key) => {
    const out = await writeCategory({ action: "add" }, "current", before, async () =>
      refusal(409, code),
    );
    expect(out.errorKey).toBe(key);
  });
});

describe("writes queued across a cycle switch", () => {
  it("sends each to the cycle it was made in and re-reads the selected one", async () => {
    let selected: "current" | "next" = "current";
    const sent: string[] = [];
    const reread: string[] = [];
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const push = createWriteQueue({
      selected: () => selected,
      data: (which) => (which === "current" ? data() : running()),
      reread: async (which) => void reread.push(which),
    });
    const send = async (before: SheetData, which: string) => {
      await gate;
      sent.push(`${which}:${before.cycle.state}`);
      return { note: null, errorKey: null };
    };
    const first = push("current", send);
    const second = push("current", send);
    selected = "next";
    release();
    expect((await first)?.shown).toBe(false);
    await second;
    expect(sent).toEqual(["current:draft", "current:draft"]);
    expect(reread).toEqual(["next", "next"]);
  });
  it("keeps going after a write that throws", async () => {
    const push = createWriteQueue({
      selected: () => "current",
      data: () => data(),
      reread: async () => {},
    });
    const bad = push("current", async () => {
      throw new Error("x");
    });
    const good = push("current", async () => ({ note: null, errorKey: null }));
    await expect(bad).rejects.toThrow("x");
    expect((await good)?.shown).toBe(true);
  });
});

describe("leaving a field", () => {
  const blur = (numeric: boolean, typed: string) => {
    const onCommit = vi.fn();
    const field = TextField({ value: "500", revision: 0, disabled: false, numeric, onCommit });
    const target = { value: typed };
    field.props.onBlur({ currentTarget: target });
    return { onCommit, target };
  };
  it("does not write 0 for an emptied money field and shows the stored value", () => {
    const { onCommit, target } = blur(true, "");
    expect(onCommit).not.toHaveBeenCalled();
    expect(target.value).toBe("500");
  });
  it("writes a typed 0 and an emptied text field", () => {
    expect(blur(true, "0").onCommit).toHaveBeenCalledWith("0");
    expect(blur(false, "").onCommit).toHaveBeenCalledWith("");
  });
});

describe("BudgetSheetView shell", () => {
  it("shows the pills, tiles, checks and five tabs", () => {
    const html = render();
    expect(html).toContain("This cycle · 16/11 – 13/12");
    expect(html).toContain("Next cycle · 14/12 – 10/01");
    expect(html).toContain("Total budget · cycle 16/11 – 13/12");
    expect(html).toContain("4 weeks · split evenly");
    expect(count(html, "Matches the cycle total")).toBe(3);
    expect(html).toContain("Every check matches.");
    expect(count(html, 'role="tab"')).toBe(5);
    expect(html).toContain('href="/budget"');
  });
  it("lists problems in their own scroll area with the tab name", () => {
    const html = render({
      problems: [
        {
          code: "total_zero",
          messageKey: "budget.plan_check.total_zero",
          params: {},
          link: { tab: "cycle", entityId: null, field: "totalVnd" },
        },
      ],
    });
    expect(html).toContain("Left: 1 things to fix.");
    expect(html).toContain("Things to fix, scroll to see more");
    expect(html).toContain("max-height:150px");
  });
  it("shows the checks box of the next cycle and leaves its draft editable", () => {
    const html = render({ cycle: "next" });
    expect(html).toContain("Every check matches.");
    expect(html).not.toContain("so it cannot be edited");
    expect(count(html, "disabled")).toBe(0);
  });
  it("has loading, empty, undrafted and error states in both languages", () => {
    for (const [locale, catalog] of [
      ["en", en],
      ["vi", vi_],
    ] as const) {
      const c = catalog as Record<string, string>;
      const state = (status: BudgetSheetViewProps["status"]) =>
        render({ locale, status, data: null });
      expect(state("loading")).toContain(c["budget.sheet.loading"]);
      expect(state("empty")).toContain(c["budget.sheet.empty"]);
      expect(state("no_next")).toContain(c["budget.sheet.next_empty"]);
      expect(state("error")).toContain(c["budget.sheet.retry"]);
      expect(render({ locale })).toContain(c["budget.sheet.title"]);
    }
  });
  it("has the same keys in both languages, sits in Budget and has no companion", () => {
    const keys = (o: Record<string, string>) =>
      Object.keys(o).filter((k) => /^budget\.(sheet|plan_check)\./.test(k));
    expect(keys(vi_).sort()).toEqual(keys(en).sort());
    expect(Object.keys(en).some((k) => k.startsWith("budgetsheet."))).toBe(false);
    expect(areaForRoute("/budget/sheet")).toBe("budget");
    expect(showsCompanion("/budget/sheet")).toBe(false);
  });
});

describe("cycle and weeks panel", () => {
  it("shows locked week figures with dates when split evenly", () => {
    const html = render();
    expect(count(html, "Weekly limit (split evenly)")).toBe(4);
    expect(html).toContain("23 – 29/11");
    expect(count(html, ">Upcoming<")).toBe(4);
    expect(html).toContain("The four weeks add up to 10.000.000 ₫, matches the cycle total");
    expect(html).not.toContain("Put the remainder");
  });
  it("offers fields and moving the rest when entered by hand", () => {
    const html = render({
      data: data({
        cycle: cycle({
          weekSplit: "manual",
          weekLimitsVnd: [2_500_000, 2_500_000, 2_500_000, 0],
        }),
      }),
    });
    expect(count(html, "Weekly limit (₫)")).toBe(4);
    expect(html).toContain('data-zero="true"');
    expect(html).toContain("left: 2.500.000 ₫ unallocated");
    expect(html).toContain("Put the remainder into week 4");
  });
  it("locks a running cycle and offers the next one", () => {
    const html = render({ data: running() });
    expect(html).toContain(">Past<");
    expect(html).toContain(">Running<");
    expect(html).toContain("This cycle's commitment is signed, so it cannot be edited.");
    expect(html).toContain("Edit for the next cycle");
    expect(count(html, "disabled")).toBe(3);
  });
  it.each([
    ["en", 3, "because the other three weeks already take"],
    ["vi", 3, "vì ba tuần còn lại đã chiếm"],
    ["en", 4, "because the other four weeks already take"],
    ["en", 1, "because the other week already takes"],
    ["vi", 1, "vì tuần còn lại đã chiếm"],
    ["en", 8, "because the other 8 weeks already take"],
  ] as const)("words the capped week in %s with %i other weeks", (locale, others, expected) => {
    const params = { week: 2, stored: "1 ₫", taken: "2 ₫", total: "3 ₫", others };
    const html = render({ locale, note: { key: "budget.sheet.note.week_capped", params } });
    expect(html).toContain(expected);
  });
  it("shows the gold note", () => {
    const html = render({ note: { key: "budget.sheet.note.moved", params: { week: 4 } } });
    expect(html).toContain("into week 4.");
  });
});

describe("categories panel", () => {
  const panel = (over: Partial<BudgetSheetViewProps> = {}) =>
    render({ tab: "categories", ...over });

  it("has one amount, priority, kind, account and code per category, rows locked", () => {
    const html = panel();
    expect(html).toContain('value="Food"');
    expect(html).toContain('value="C1"');
    expect(html).toContain('value="7600000"');
    expect(html).toContain("Spending account · Vietcombank");
    expect(count(html, ">Edit</button>")).toBe(2);
    expect(count(html, "<select")).toBe(6);
    expect(count(html, '<select class="bsheet-in" aria-label="Priority" disabled=""')).toBe(2);
    expect(html).toContain("Category table, scroll to see more");
    expect(html).toContain("max-height:420px");
    expect(html).toContain("Categories add up to 10.000.000 ₫");
    expect(html).not.toContain("Split evenly:");
  });
  it("opens one row for editing", () => {
    const html = panel({ openRows: new Set([id(101)]) });
    expect(count(html, ">Lock</button>")).toBe(1);
    expect(count(html, ">Edit</button>")).toBe(1);
    expect(count(html, '<select class="bsheet-in" aria-label="Priority" disabled=""')).toBe(1);
  });
  it("offers to split what is left", () => {
    const html = panel({ data: data({ categories: [row(1, "Food", 9_500_000, SPEND)] }) });
    expect(html).toContain("Split evenly: 500.000 ₫ remaining across the categories");
  });
  it("keeps header and add button with no category", () => {
    const html = panel({ data: data({ categories: [] }) });
    expect(html).toContain("No categories yet");
    expect(html).toContain("Add category");
  });
  it("disables edit and delete, and hides add and spread, in a running cycle", () => {
    const html = panel({ data: running(), openRows: new Set([id(101)]) });
    expect(count(html, 'aria-pressed="false" disabled="">Edit</button>')).toBe(2);
    expect(count(html, 'disabled="">Delete</button>')).toBe(2);
    expect(html).not.toContain(">Lock</button>");
    expect(html).not.toContain("Add category");
    expect(html).toContain("Edit for the next cycle");
  });
  it("shows the fixed-costs note only when there is one", () => {
    expect(panel()).not.toContain("Fixed costs you noted");
    expect(panel({ data: data({ fixedCostsNote: "Rent 2.000.000" }) })).toContain(
      "Fixed costs you noted during setup: Rent 2.000.000",
    );
  });
});
