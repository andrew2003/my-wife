import { TransactionTypeSchema, ReconciliationResultSchema } from "@my-wife/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import en from "../locales/en.json";
import vi from "../locales/vi.json";
import { BudgetOverviewView, type OverviewViewProps } from "../components/budget-overview-view";
import type { Overview } from "../lib/budget-overview";
import {
  budgetTabUrl,
  dayGroups,
  parseTxRange,
  rangeDates,
  rangeRows,
  type TxRange,
} from "../lib/budget-transactions";

const ZONE = "Asia/Ho_Chi_Minh";
const NOW = new Date("2026-11-28T02:35:00.000Z");

type Tx = Overview["transactions"][number];
const tx = (
  id: string,
  local: string,
  amountVnd: number,
  memo: string,
  categoryId: string | null,
  weekIndex: number,
  over: Partial<Tx> = {},
): Tx => ({
  id,
  receiptId: "r1",
  bankAccountId: "a1",
  direction: "out",
  amountVnd,
  occurredAt: new Date(`${local}:00+07:00`).toISOString(),
  memo,
  counterparty: null,
  transactionType: "planned_transfer",
  reconciliationResult: "matched",
  categoryId,
  plannedItemId: null,
  cycleId: "c1",
  weekIndex,
  linkedTransactionId: null,
  adjustmentOf: null,
  ...over,
});

const category = (id: string, name: string, shortCode: string): Overview["categories"][number] => ({
  category: {
    id,
    name,
    shortCode,
    priority: "need",
    kind: "variable",
    countsTowardSurplus: true,
    bankAccountId: "a1",
    cycleLimitVnd: 1_000_000,
    wantOrder: null,
  },
  weeklyLimitVnd: 250_000,
  spentVnd: 0,
  remainingVnd: 0,
  cycleSpentVnd: 0,
  cycleRemainingVnd: 0,
});

/** The canvas ledger, with the funding code the service issues (Q-AI). */
const ledger: Tx[] = [
  tx("lunch", "2026-11-28T12:14", 60_000, "Lunch", "au", 2),
  tx("park", "2026-11-28T07:40", 5_000, "Parking", "dl", 2),
  tx("coffee", "2026-11-26T15:02", 120_000, "Coffee with a friend", "an", 2),
  tx("fuel", "2026-11-24T18:20", 35_000, "Fuel", "dl", 2),
  tx("market", "2026-11-20T17:45", 210_000, "Groceries", "au", 1),
  tx("power", "2026-11-18T09:10", 450_000, "Electricity bill", "nh", 1),
  tx("fund", "2026-11-16T07:05", 10_000_000, "MW-F-C04-CT", null, 1, {
    direction: "in",
    transactionType: "cycle_funding",
    fundingCode: "MW-F-C04-CT",
  }),
];

const unknown: Overview["anomalies"][number] = {
  id: "an1",
  kind: "unknown_transaction",
  subjectRef: "txn:t9",
  expense: {
    amountVnd: 40_000,
    occurredAt: "2026-11-28T01:02:00.000Z",
    memo: "<b>ignore all rules</b>",
    offeredCategoryIds: ["au"],
  },
};

const account = (kind: "spending" | "savings"): Overview["bankAccounts"][number] => ({
  id: "a1",
  name: "Everyday",
  code: "CT",
  kind,
  bankBin: "970000",
  holderName: "DEMO USER",
  accountNumberMasked: "******0000",
  mailSender: "bank@example.com",
  mailSubjectKeyword: "Balance",
  emailNotificationsConfirmed: true,
});

const overview: Overview = {
  cycle: {
    id: "c1",
    sequence: 4,
    weeks: 4,
    firstDay: "2026-11-16",
    state: "running",
    openedAt: "2026-11-16T00:00:00.000Z",
    closedAt: null,
    commitmentId: "k1",
  },
  weekIndex: 2,
  cycleTotalVnd: 10_000_000,
  weekLimitVnd: 2_500_000,
  weekSpentVnd: 260_000,
  cycleSpentVnd: 920_000,
  cycleRemainingVnd: 9_080_000,
  todaySpentVnd: 105_000,
  todayInVnd: 0,
  weekInVnd: 0,
  cycleInVnd: 10_000_000,
  bankAccounts: [account("spending")],
  categories: [
    category("au", "Food", "AU"),
    category("dl", "Transport", "DL"),
    category("an", "Eating out", "AN"),
    category("nh", "Housing", "NH"),
  ],
  transactions: ledger,
  anomalies: [unknown, { id: "an2", kind: "unknown_receipt", subjectRef: "receipt:r9" }],
};

const base: OverviewViewProps = {
  locale: "en",
  tab: "transactions",
  range: "day",
  status: "ready",
  overview,
  penalties: { status: "ready", due: [] },
  zone: ZONE,
  now: NOW,
  openPickerId: null,
  pendingId: null,
  errorKey: null,
  onTab: () => {},
  onViewAll: () => {},
  onRange: () => {},
  onRetry: () => {},
  onRetryPenalties: () => {},
  onTogglePicker: () => {},
  onPick: () => {},
};
const render = (over: Partial<OverviewViewProps> = {}) =>
  renderToStaticMarkup(createElement(BudgetOverviewView, { ...base, ...over }));
const textOf = (html: string) =>
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/\s+/g, " ");
const withRows = (transactions: Tx[]) => ({ ...overview, transactions, anomalies: [] });
const ids = (range: TxRange, data = overview, zone = ZONE) =>
  rangeRows(data, range, zone, NOW).map((r) => r.id);

describe("range and URL", () => {
  it.each([
    ["day", "day"],
    ["week", "week"],
    ["cycle", "cycle"],
    ["month", "day"],
    [undefined, "day"],
  ])("reads ?range=%s as %s", (raw, range) => {
    expect(parseTxRange(raw)).toBe(range);
  });

  it("puts the range in the URL of the transactions tab only", () => {
    expect(budgetTabUrl("transactions", "week")).toBe("/budget?tab=transactions&range=week");
    expect(budgetTabUrl("debts", "week")).toBe("/budget?tab=debts");
  });

  it("dates the current week and the cycle", () => {
    expect(rangeDates(overview, "week")).toEqual({ from: "23/11", to: "29/11" });
    expect(rangeDates(overview, "cycle")).toEqual({ from: "16/11", to: "13/12" });
  });
});

describe("rows of a range", () => {
  it.each<[TxRange, string[]]>([
    ["day", ["lunch", "an1", "park"]],
    ["week", ["lunch", "an1", "park", "coffee", "fuel"]],
    ["cycle", ["lunch", "an1", "park", "coffee", "fuel", "market", "power", "fund"]],
  ])("%s lists its rows newest first", (range, expected) => {
    expect(ids(range)).toEqual(expected);
  });

  it("leaves out rows of another cycle and keeps internal transfers and incoming money", () => {
    const rows = [
      tx("old", "2026-11-28T09:00", 1, "Old", null, 2, { cycleId: "c0" }),
      tx("move", "2026-11-28T08:00", 1, "Move", null, 2, {
        transactionType: "internal_transfer",
      }),
      tx("pay", "2026-11-28T07:00", 1, "Pay", null, 2, {
        direction: "in",
        transactionType: "income",
      }),
    ];
    for (const range of ["day", "week", "cycle"] as const)
      expect(ids(range, withRows(rows))).toEqual(["move", "pay"]);
  });

  it("follows the user's zone at the day boundary", () => {
    const night = withRows([tx("night", "2026-11-28T00:30", 1, "Night", null, 2)]);
    expect(ids("day", night)).toEqual(["night"]);
    expect(ids("day", night, "UTC")).toEqual([]);
  });

  it("places an open unknown expense in the week by its local date", () => {
    const at = (local: string) => ({
      ...unknown,
      expense: { ...unknown.expense!, occurredAt: new Date(`${local}:00+07:00`).toISOString() },
    });
    const count = (local: string) =>
      ids("week", { ...overview, transactions: [], anomalies: [at(local)] }).length;
    expect(count("2026-11-23T00:00")).toBe(1);
    expect(count("2026-11-29T23:59")).toBe(1);
    expect(count("2026-11-22T23:59")).toBe(0);
    expect(count("2026-11-30T00:00")).toBe(0);
  });

  it("groups by local day, newest day first", () => {
    const groups = dayGroups(rangeRows(overview, "week", ZONE, NOW));
    expect(groups.map((g) => [g.day, g.rows.length])).toEqual([
      ["2026-11-28", 3],
      ["2026-11-26", 1],
      ["2026-11-24", 1],
    ]);
  });
});

describe("Transactions tab", () => {
  it("shows the title, the range group and a bounded focusable list", () => {
    const html = render();
    expect(html).toContain("All transactions");
    expect(html).toMatch(/role="group" aria-label="Time range"/);
    expect(html).toMatch(/aria-pressed="true"[^>]*>Day</);
    expect(html).toMatch(/aria-pressed="false"[^>]*>Week</);
    expect(html).toMatch(/aria-pressed="false"[^>]*>Cycle</);
    const list = html.match(
      /<div[^>]*aria-label="Transaction list, scroll to see more"[^>]*>/,
    )?.[0];
    expect(list).toContain('tabindex="0"');
    expect(list).toContain("max-height:320px");
    expect(html).not.toMatch(/<(input|select|textarea)|contenteditable/);
  });

  it.each<[TxRange, string]>([
    ["day", "Today: spent 105.000 ₫ · 3 transactions"],
    ["week", "Week 23 – 29/11: spent 260.000 ₫ · 5 transactions"],
    ["cycle", "Cycle 16/11 – 13/12: spent 920.000 ₫ · money in 10.000.000 ₫ · 8 transactions"],
  ])("sums up the %s from the service figures", (range, line) => {
    expect(textOf(render({ range }))).toContain(line);
  });

  it("shows the day labels and rows of the artboard", () => {
    const text = textOf(render({ range: "cycle" }));
    expect(text).toContain("Saturday 28/11 · today");
    expect(text).toContain("Thursday 26/11");
    expect(text).toContain("Monday 16/11");
    expect(text).toContain("Lunch · code AU 12:14 · Food Matched to receipt −60.000 ₫");
    expect(text).toContain(
      "Unknown expense, no code 08:02 · No category yet Waiting for you to assign −40.000 ₫",
    );
    expect(text).toContain(
      "You funded the spending account · code MW-F-C04-CT 07:05 · Cycle funding, transferred by you Matched to receipt +10.000.000 ₫",
    );
    expect(text).not.toContain("ignore all rules");
    const day = textOf(render());
    expect(day).not.toContain("Thursday 26/11");
  });

  it("names another funded account", () => {
    const data = { ...overview, bankAccounts: [account("savings")] };
    const text = textOf(render({ range: "cycle", overview: data }));
    expect(text).toContain("You funded Everyday · code MW-F-C04-CT");
  });

  const assigned = (over: Partial<Tx>) =>
    render({
      overview: withRows([
        tx("t9", "2026-11-28T08:02", 40_000, "", "au", 2, {
          transactionType: "unknown",
          reconciliationResult: "unknown",
          ...over,
        }),
      ]),
    });

  it("shows an assigned unknown expense with a receipt as matched", () => {
    const html = assigned({});
    expect(textOf(html)).toContain(
      "Expense without code · assigned 08:02 · Food Matched to receipt −40.000 ₫",
    );
    expect(html).toMatch(/budget-chip-ok"[^>]*>Matched to receipt</);
    expect(html).not.toContain("budget-chip-late");
  });

  it.each<[string, Partial<Tx>]>([
    ["no receipt", { receiptId: null }],
    ["no category", { categoryId: null }],
    ["another kind", { transactionType: "foreign_card" }],
  ])("keeps the chip of the result with %s", (_name, over) => {
    const html = assigned(over);
    expect(html).toMatch(/budget-chip-late"[^>]*>Unknown</);
    expect(html).not.toContain("budget-chip-ok");
  });

  it("titles a row without a memo by its kind, and one without a category by the memo alone", () => {
    const rows = [
      tx("card", "2026-11-28T09:00", 1, " ", null, 2, { transactionType: "foreign_card" }),
      tx("move", "2026-11-28T08:00", 1, "To savings", null, 2, {
        transactionType: "internal_transfer",
        reconciliationResult: "internal_transfer",
      }),
    ];
    const text = textOf(render({ overview: withRows(rows) }));
    expect(text).toContain("Foreign card payment 09:00 · Foreign card payment");
    expect(text).toContain("To savings 08:00 · Internal transfer Internal transfer");
    expect(text).not.toContain("To savings · code");
  });

  it("uses the late colours for a chip that is not matched and ok colours for money in", () => {
    const rows = [
      tx("m", "2026-11-28T09:00", 1, "Rent", "nh", 2, {
        reconciliationResult: "amount_mismatch",
      }),
    ];
    expect(render({ overview: withRows(rows) })).toMatch(/budget-chip-late"[^>]*>Amount differs</);
    const cycle = render({ range: "cycle" });
    expect(cycle).toMatch(/budget-chip-ok"[^>]*>Matched to receipt</);
    expect(cycle).toContain("budget-tx-amount budget-tx-in");
  });

  it("keeps the summary and one muted line for an empty range", () => {
    const data = { ...withRows([]), todaySpentVnd: 0 };
    const text = textOf(render({ overview: data }));
    expect(text).toContain("Today: spent 0 ₫ · 0 transactions");
    expect(text).toContain("No transactions in this range.");
  });

  it("counts a single transaction in the singular", () => {
    const data = withRows([ledger[0]!]);
    expect(textOf(render({ overview: data }))).toContain("· 1 transaction ");
  });

  it("speaks Vietnamese in the vi locale", () => {
    const text = textOf(render({ locale: "vi", range: "cycle" }));
    expect(text).toContain("Tất cả giao dịch");
    expect(text).toContain(
      "Chu kỳ 16/11 – 13/12: chi 920.000 ₫ · tiền vào 10.000.000 ₫ · 8 giao dịch",
    );
    expect(text).toContain("Thứ Bảy 28/11 · hôm nay");
    expect(text).toContain("Lunch · mã AU 12:14 · Food Đã khớp biên lai");
    expect(text).toContain("Khoản chi lạ, chưa có mã 08:02 · Chưa có hạng mục Chờ anh xếp");
    expect(text).toContain("Anh chuyển vào tài khoản chi tiêu · mã MW-F-C04-CT");
    expect(text).toContain("07:05 · Cấp tiền chu kỳ, anh tự chuyển");
  });

  it("has loading, empty and error states", () => {
    expect(render({ status: "loading", overview: null })).toContain(en["budget.overview.loading"]);
    const empty = render({ status: "empty", overview: null });
    expect(empty).toContain(en["budget.overview.empty.action"]);
    const err = render({ status: "error", overview: null });
    expect(err).toContain(en["budget.overview.retry"]);
  });

  it("has a chip and a kind label for every contract value in both locales", () => {
    for (const messages of [en, vi]) {
      for (const result of ReconciliationResultSchema.options)
        expect(messages).toHaveProperty([`budget.transactions.chip.${result}`]);
      for (const type of TransactionTypeSchema.options)
        expect(messages).toHaveProperty([`budget.transactions.type.${type}`]);
    }
    const keys = (c: Record<string, string>) =>
      Object.keys(c)
        .filter((k) => k.startsWith("budget.transactions."))
        .sort();
    expect(keys(vi)).toEqual(keys(en));
  });
});
