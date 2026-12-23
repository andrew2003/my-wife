import { lateSpendOptions } from "./late-spend";
import { randomUUID } from "node:crypto";
import type { EventEnvelope, SettingKey } from "@my-wife/contracts";
import { buildFundRequests } from "./approval";
import { evaluateBalance, type BalanceInput } from "./balance-check";
import { deductionOf } from "./deduction";
import { createDebtOpener, type DebtRecord } from "./debts";
import { heldReceiptOf } from "./held-receipts";
import {
  createOnboardingHandler,
  type SampleAccountTemplate,
  type SampleBudgetRecord,
  type SampleBudgetStore,
} from "./onboarding";
import { percentFrom, type LimitAdjustment, type OverspendRecord } from "./overspend";
import { allocateByRatio, type SampleCategoryTemplate } from "./sample-budget";
import type { TransactionRecord } from "./transactions";
import { createUnknownSpendHandlers } from "./unknown-spend";
import { createWeeklyMenuService, type MenuDish, type WeeklyMenuStore } from "./weekly-menu";

export interface DemoSeedDeps {
  store: SampleBudgetStore;
  userId: string;
  /** Time is a parameter so the seed can be simulated. */
  now: () => Date;
  locale: "vi" | "en";
  /** Receives the events the seed would publish; the demo passes a no-op. */
  publish?: (event: EventEnvelope) => void | Promise<void>;
  /** When given, every week of the new cycle also gets a proposed menu. */
  menus?: WeeklyMenuStore;
  readSettings?: (userId: string) => Promise<Partial<Record<SettingKey, unknown>>>;
}

/** Demo data, not interface text: dish names are stored content in the user's language. */
const DEMO_DISHES: Record<"vi" | "en", MenuDish[]> = {
  vi: [
    {
      name: "Cơm gà",
      ingredients: [
        { name: "Gạo", unit: "kg", quantity: 1, unitPriceVnd: 20_000 },
        { name: "Thịt gà", unit: "kg", quantity: 1, unitPriceVnd: 70_000 },
      ],
    },
    {
      name: "Canh rau",
      ingredients: [{ name: "Rau cải", unit: "kg", quantity: 1, unitPriceVnd: 25_000 }],
    },
  ],
  en: [
    {
      name: "Chicken rice",
      ingredients: [
        { name: "Rice", unit: "kg", quantity: 1, unitPriceVnd: 20_000 },
        { name: "Chicken", unit: "kg", quantity: 1, unitPriceVnd: 70_000 },
      ],
    },
    {
      name: "Vegetable soup",
      ingredients: [{ name: "Greens", unit: "kg", quantity: 1, unitPriceVnd: 25_000 }],
    },
  ],
};

const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;
/** The demo user keeps the default zone, Asia/Ho_Chi_Minh, which has no daylight saving. */
const ZONE_OFFSET_MS = 7 * 60 * MINUTE_MS;

const DEMO_SPENDING_ACCOUNT_CODE = "CT";
const DEMO_BILLS_ACCOUNT_CODE = "HD";

/** Made-up bank sender of the demo; the dev runner registers it in the admin sender map. */
export const DEMO_MAIL_SENDER = "alerts@bank.example.test";
const NO_MAIL = { mailSender: "", mailSubjectKeyword: "" };
const demoMail = (mailSubjectKeyword: string) => ({
  mailSender: DEMO_MAIL_SENDER,
  mailSubjectKeyword,
});

/**
 * The made-up accounts of the `BudgetSheet` artboard: spending `CT`, bills `HD` and penalty
 * savings `TP`, and no savings account. Names are stored content, like the dish names above. The
 * test BIN of the sample accounts has no bank name, so the sheet shows the account name alone.
 */
const DEMO_ACCOUNTS: Record<"vi" | "en", readonly SampleAccountTemplate[]> = {
  vi: [
    {
      kind: "spending",
      code: DEMO_SPENDING_ACCOUNT_CODE,
      name: "Tài khoản chi tiêu",
      accountNumber: "9990000101",
      ...demoMail("Biên lai chuyển tiền qua tài khoản"),
    },
    {
      kind: "spending",
      code: DEMO_BILLS_ACCOUNT_CODE,
      name: "Tài khoản hoá đơn",
      accountNumber: "9990000104",
      ...demoMail("Thông báo giao dịch"),
    },
    {
      kind: "penalty_savings",
      code: "TP",
      name: "Tiết kiệm phạt",
      accountNumber: "9990000103",
      ...NO_MAIL,
    },
  ],
  en: [
    {
      kind: "spending",
      code: DEMO_SPENDING_ACCOUNT_CODE,
      name: "Spending account",
      accountNumber: "9990000101",
      ...demoMail("Transfer receipt"),
    },
    {
      kind: "spending",
      code: DEMO_BILLS_ACCOUNT_CODE,
      name: "Bills account",
      accountNumber: "9990000104",
      ...demoMail("Transaction notification"),
    },
    {
      kind: "penalty_savings",
      code: "TP",
      name: "Penalty savings",
      accountNumber: "9990000103",
      ...NO_MAIL,
    },
  ],
};

type DemoCategory = SampleCategoryTemplate & { name: Record<"vi" | "en", string> };

const demoCategory = (
  key: string,
  shortCode: string,
  priority: "need" | "want",
  wantOrder: number | null,
  ratioBp: number,
  vi: string,
  en: string,
): DemoCategory => ({
  key,
  shortCode,
  priority,
  kind: "variable",
  countsTowardSurplus: true,
  accountKind: "spending",
  wantOrder,
  ratioBp,
  name: { vi, en },
});

/**
 * Demo data: the five categories of the `Budget` artboard. All are `variable`, so each can be
 * chosen for an unknown expense. The names are stored content, like the dish names above.
 */
export const DEMO_BUDGET_TEMPLATE: readonly DemoCategory[] = [
  demoCategory("food", "AU", "need", null, 3200, "Ăn uống", "Food"),
  demoCategory("transport", "DL", "need", null, 1200, "Đi lại", "Transport"),
  {
    ...demoCategory(
      "fixed_bills",
      "NH",
      "need",
      null,
      2400,
      "Nhà cửa, hoá đơn",
      "Housing and bills",
    ),
    accountCode: DEMO_BILLS_ACCOUNT_CODE,
  },
  demoCategory("eating_out", "AN", "want", 1, 1600, "Ăn ngoài, cà phê", "Eating out and coffee"),
  demoCategory("entertainment", "GT", "want", 2, 1600, "Giải trí", "Entertainment"),
];

/**
 * A wall-clock moment of the artboard: `day` counts from the Monday of the previous week, so
 * the canvas week (16 to 29 November) maps onto the weeks around the demo clock.
 */
interface DemoMoment {
  day: number;
  hour: number;
  minute: number;
}

/** What the `Budget` artboard shows as booked, oldest first. */
const DEMO_SPENDING: (DemoMoment & {
  shortCode: string;
  amountVnd: number;
  memo: Record<"vi" | "en", string>;
})[] = [
  [2, 9, 10, "NH", 450_000, "Tiền điện", "Electricity bill"] as const,
  [4, 17, 45, "AU", 210_000, "Đi chợ", "Groceries"] as const,
  [8, 18, 20, "DL", 35_000, "Đổ xăng", "Fuel"] as const,
  [10, 15, 2, "AN", 120_000, "Cà phê với bạn", "Coffee with a friend"] as const,
  [12, 7, 40, "DL", 5_000, "Gửi xe", "Parking"] as const,
  [12, 12, 14, "AU", 60_000, "Cơm trưa", "Lunch"] as const,
].map(([day, hour, minute, shortCode, amountVnd, vi, en]) => ({
  day,
  hour,
  minute,
  shortCode,
  amountVnd,
  memo: { vi, en },
}));

/** The artboard shows the fourth cycle, funded into the spending account `CT`. */
const DEMO_CYCLE_SEQUENCE = 4;
/** When the funding arrived; the cycle of the artboard starts at this moment. */
const DEMO_FUNDING: DemoMoment = { day: 0, hour: 7, minute: 5 };

/** The open unknown expense of the artboard. */
const DEMO_UNKNOWN: DemoMoment & { amountVnd: number } = {
  day: 12,
  hour: 8,
  minute: 2,
  amountVnd: 40_000,
};

/**
 * The receipt of a new bank email layout that waits for the user's confirmation (MW-493, decision
 * AS-A): a second receipt for the 26/11 coffee, same data, another bank reference. It is held and
 * never booked, so the booked coffee row of the overview stays. Ingest holds its own copy.
 */
export const DEMO_TEMPLATE_RECEIPT_ID = "demo-template-receipt";
export const DEMO_TEMPLATE_RECEIPT: DemoMoment & {
  amountVnd: number;
  /** The category of the coffee: Eating out and coffee (B-93). The memo holds no code. */
  shortCode: string;
  memo: Record<"vi" | "en", string>;
} = {
  day: 10,
  hour: 15,
  minute: 2,
  amountVnd: 120_000,
  shortCode: "AN",
  memo: { vi: "Cà phê với bạn", en: "Coffee with a friend" },
};

/**
 * The weekly balance check of the spending account (made-up number): the balance of Monday
 * midnight and the balance now, which is `DEMO_BALANCE_GAP_VND` lower than the ledger explains.
 */
const DEMO_PREVIOUS_BALANCE_VND = 3_000_000;
const DEMO_BALANCE_GAP_VND = 25_000;

/** The two debts of the artboard (due 5 December and 30 November), with no funding category. */
const DEMO_DEBTS: (Pick<DebtRecord, "kind" | "person" | "amountVnd" | "settledVnd"> & {
  due: DemoMoment;
})[] = [
  {
    kind: "receivable",
    person: "Minh",
    amountVnd: 500_000,
    settledVnd: 200_000,
    due: { day: 19, hour: 12, minute: 0 },
  },
  {
    kind: "payable",
    person: "Lan",
    amountVnd: 200_000,
    settledVnd: 0,
    due: { day: 14, hour: 12, minute: 0 },
  },
];

/**
 * The three closed cycles before the cycle of the artboard (ADR 0098), oldest first. `spentVnd`
 * holds what each of the four weeks spent; a week stays within every category limit except the
 * weeks of `DEMO_OVER_LIMIT_WEEKS`. Cycle 1 ran in trial mode with a smaller budget.
 */
const DEMO_PAST_CYCLES: { sequence: number; totalVnd: number; weekSpentVnd: number[] }[] = [
  { sequence: 1, totalVnd: 9_000_000, weekSpentVnd: [2_200_000, 2_150_000, 2_180_000, 2_120_000] },
  { sequence: 2, totalVnd: 10_000_000, weekSpentVnd: [2_460_000, 2_480_000, 2_500_000, 2_370_000] },
  { sequence: 3, totalVnd: 10_000_000, weekSpentVnd: [2_300_000, 2_150_000, 2_410_000, 2_380_000] },
];

/** Fault points and the issued fault-tier penalty of seeded weeks; a week not listed is clean. */
const DEMO_HISTORY_FAULTS: {
  sequence: number;
  weekIndex: number;
  points: number;
  penaltyVnd: number;
}[] = [
  { sequence: 2, weekIndex: 2, points: 1, penaltyVnd: 0 },
  // Week 12 - 18/10: the one fault of the week was waived by the system, so it is clean.
  { sequence: 2, weekIndex: 4, points: 0, penaltyVnd: 0 },
  { sequence: 3, weekIndex: 1, points: 6, penaltyVnd: 100_000 },
  { sequence: 3, weekIndex: 3, points: 4, penaltyVnd: 50_000 },
];

/**
 * The two weeks of the past cycles that went over a limit (MW-489, `BudgetPenalties` artboard):
 * Eating out and coffee in week 1 of cycle 3 (19 to 25 October) and Entertainment in week 3 of
 * cycle 2 (5 to 11 October). `receipts` lists what each category booked in the week, one amount
 * per receipt; a category not listed shares the rest of the week's spending by ratio. The week
 * totals equal the figures of `DEMO_PAST_CYCLES`, and the week after each overspend stays within
 * its reduced limit, so the seed carries no other over-limit row.
 */
const DEMO_OVER_LIMIT_WEEKS: {
  sequence: number;
  weekIndex: number;
  receipts: Record<string, number[]>;
}[] = [
  {
    sequence: 3,
    weekIndex: 1,
    receipts: {
      AU: [380_000, 220_000],
      DL: [250_000],
      NH: [500_000],
      AN: [150_000, 120_000, 180_000, 100_000],
      GT: [400_000],
    },
  },
  {
    sequence: 3,
    weekIndex: 2,
    receipts: {
      AU: [460_000, 300_000],
      DL: [290_000],
      NH: [580_000],
      AN: [240_000],
      GT: [280_000],
    },
  },
  {
    sequence: 2,
    weekIndex: 3,
    receipts: {
      AU: [480_000, 300_000],
      DL: [290_000],
      NH: [590_000],
      AN: [380_000],
      GT: [250_000, 210_000],
    },
  },
  {
    sequence: 2,
    weekIndex: 4,
    receipts: {
      AU: [480_000, 300_000],
      DL: [290_000],
      NH: [590_000],
      AN: [380_000],
      GT: [330_000],
    },
  },
];

const PAST_CYCLE_WEEKS = 4;
const DEMO_CYCLE_WEEKS = 4;

/** The Monday a past cycle began: the cycle of the artboard began on `firstMonday`. */
function pastCycleStart(firstMonday: number, sequence: number): number {
  return firstMonday - (DEMO_CYCLE_SEQUENCE - sequence) * DEMO_CYCLE_WEEKS * 7 * DAY_MS;
}

const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/**
 * What `rules` holds for the seeded weeks: the weeks with fault points, so the demo's `rules`
 * store and the history of `budget` tell the same story. Pure; `now` is the demo clock.
 */
export function demoHistoryWeekFaults(
  now: Date,
): { firstDay: string; points: number; penaltyVnd: number }[] {
  const firstMonday = weekMonday(now) - 7 * DAY_MS;
  return DEMO_HISTORY_FAULTS.map((f) => ({
    firstDay: isoDay(pastCycleStart(firstMonday, f.sequence) + (f.weekIndex - 1) * 7 * DAY_MS),
    points: f.points,
    penaltyVnd: f.penaltyVnd,
  }));
}

/**
 * Pure: the closed cycles and weeks behind the History tab. Each past cycle keeps its own copy of
 * the categories with its own ids; each week books one outgoing transaction per category, split
 * in the proportion of the category limits, so no week is over its limit.
 */
function buildDemoHistory(
  record: SampleBudgetRecord,
  firstMonday: number,
): Parameters<SampleBudgetStore["seedPastCycles"]>[1] {
  const ratios = DEMO_BUDGET_TEMPLATE.map((c) => c.ratioBp);
  const pastCycles: Parameters<SampleBudgetStore["seedPastCycles"]>[1]["pastCycles"] = [];
  const closedWeeks: SampleBudgetRecord["closedWeeks"] = [];
  const transactions: TransactionRecord[] = [];
  const overspends: OverspendRecord[] = [];
  const limitAdjustments: LimitAdjustment[] = [];
  const deductionPercent = percentFrom({});
  for (const past of DEMO_PAST_CYCLES) {
    const start = pastCycleStart(firstMonday, past.sequence);
    const id = `demo-cycle-${past.sequence}`;
    const limits = allocateByRatio(past.totalVnd, ratios, 1_000);
    const categories = DEMO_BUDGET_TEMPLATE.map((template, index) => {
      const current = record.categories.find((c) => c.key === template.key)!;
      return { ...current, id: `${id}-${template.key}`, cycleLimitVnd: limits[index]! };
    });
    pastCycles.push({
      cycle: {
        id,
        sequence: past.sequence,
        weeks: PAST_CYCLE_WEEKS,
        firstDay: isoDay(start),
        state: "closed",
        openedAt: new Date(start - ZONE_OFFSET_MS).toISOString(),
        closedAt: new Date(start + PAST_CYCLE_WEEKS * 7 * DAY_MS - ZONE_OFFSET_MS).toISOString(),
        commitmentId: `demo-commitment-${id}`,
      },
      categories,
      plannedItems: [],
      publishedPlanWeeks: [],
    });
    past.weekSpentVnd.forEach((spentVnd, week) => {
      closedWeeks.push({ cycleId: id, weekIndex: week + 1 });
      const listed = DEMO_OVER_LIMIT_WEEKS.find(
        (w) => w.sequence === past.sequence && w.weekIndex === week + 1,
      );
      const shares = allocateByRatio(spentVnd, ratios, 1_000);
      // Wednesday noon, local time: well inside the week whatever the zone.
      const at = new Date(start + (week * 7 + 2) * DAY_MS + 12 * 60 * MINUTE_MS - ZONE_OFFSET_MS);
      categories.forEach((category, index) => {
        const amounts = listed ? (listed.receipts[category.shortCode] ?? []) : [shares[index]!];
        amounts.forEach((amountVnd, receipt) => {
          if (amountVnd === 0) return;
          const key = `${id}-w${week + 1}-${category.key}${receipt === 0 ? "" : `-${receipt + 1}`}`;
          transactions.push({
            id: `demo-history-${key}`,
            cycleId: id,
            receiptId: `demo-history-receipt-${key}`,
            bankTransactionRef: `demo-history-${key}`,
            bankAccountId: category.bankAccountId,
            direction: "out",
            amountVnd,
            // Receipts of one category and week are a minute apart.
            occurredAt: new Date(at.getTime() + receipt * MINUTE_MS).toISOString(),
            memo: category.name,
            counterparty: null,
            transactionType: "planned_transfer",
            reconciliationResult: "matched",
            categoryId: category.id,
            announced: true,
          });
        });
        const weeklyLimitVnd = category.cycleLimitVnd / PAST_CYCLE_WEEKS;
        const spentInWeek = amounts.reduce((a, b) => a + b, 0);
        if (!listed || spentInWeek <= weeklyLimitVnd) return;
        const excessVnd = spentInWeek - weeklyLimitVnd;
        const deductionVnd = deductionOf(excessVnd, deductionPercent);
        overspends.push({
          id: `demo-overspend-${id}-w${week + 1}-${category.key}`,
          cycleId: id,
          weekIndex: week + 1,
          categoryId: category.id,
          priority: category.priority,
          weeklyLimitVnd,
          spentVnd: spentInWeek,
          excessVnd,
          announced: true,
        });
        limitAdjustments.push({ categoryId: category.id, weekIndex: week + 2, deductionVnd });
      });
    });
  }
  // Week 1 of the cycle of the artboard is over; its spending is the six rows booked above.
  closedWeeks.push({ cycleId: record.cycle.id, weekIndex: 1 });
  return { pastCycles, closedWeeks, transactions, overspends, limitAdjustments };
}

/**
 * Pure: the two balances of the spending account to submit to the weekly balance check, oldest
 * first (MW-493). The first is the baseline of Monday midnight; the second, taken at `now`, is
 * `DEMO_BALANCE_GAP_VND` lower than the ledger explains, which is above the tolerance, so the
 * check opens a missing receipt row. The unknown expense counts as explained, as the check does.
 */
export function demoBalanceSnapshots(record: SampleBudgetRecord, now: Date): BalanceInput[] {
  const account = record.accounts.find((a) => a.code === DEMO_SPENDING_ACCOUNT_CODE)!;
  const previous = {
    balanceVnd: DEMO_PREVIOUS_BALANCE_VND,
    takenAt: new Date(weekMonday(now) - ZONE_OFFSET_MS).toISOString(),
  };
  const { expectedVnd } = evaluateBalance({
    bankAccountId: account.id,
    previous,
    actual: { balanceVnd: 0, takenAt: now.toISOString() },
    transactions: [
      ...record.transactions,
      ...record.anomalies.map((a) => ({ ...a.receipt, bankAccountId: account.id })),
    ],
    fundings: record.fundings,
    toleranceVnd: 0,
  });
  return [
    { bankAccountId: account.id, source: "user", ...previous },
    {
      bankAccountId: account.id,
      source: "user",
      balanceVnd: expectedVnd - DEMO_BALANCE_GAP_VND,
      takenAt: now.toISOString(),
    },
  ];
}

/** The instant of a moment as drawn, whatever the clock says. */
function wallClock(moment: DemoMoment, firstMonday: number): Date {
  const day = firstMonday + moment.day * DAY_MS;
  return new Date(day + (moment.hour * 60 + moment.minute) * MINUTE_MS - ZONE_OFFSET_MS);
}

/**
 * The instant of a moment. A day after today is dated now, so no earlier clock shows spending
 * of a later day; on the day itself the drawn time is kept even when the clock is before it,
 * as the artboard does (lunch at 12:14 with the clock at 09:35).
 */
function instantOf(moment: DemoMoment, firstMonday: number, now: Date): Date {
  const day = firstMonday + moment.day * DAY_MS;
  const today = localMidnight(now);
  if (day > today) return now;
  return wallClock(moment, firstMonday);
}

/** The local date of `at` in the demo's zone, as the UTC instant of that date's 00:00. */
function localMidnight(at: Date): number {
  return Math.floor((at.getTime() + ZONE_OFFSET_MS) / DAY_MS) * DAY_MS;
}

/** The Monday of the local week of `at`, as `budget` counts the weeks of a cycle. */
function weekMonday(at: Date): number {
  const day = localMidnight(at);
  return day - ((new Date(day).getUTCDay() + 6) % 7) * DAY_MS;
}

/**
 * Gives the demo user a running cycle through the same store operations a real user goes
 * through (draft, approval, funding receipts, opening), so every step keeps its audit record.
 * The cycle is in its second week, as on the canvas, with the categories, the booked spending
 * and the one unknown expense the `Budget` artboard draws.
 * Idempotent: a user that already has a cycle is left as it is.
 */
export async function seedDemoBudget(deps: DemoSeedDeps): Promise<"seeded" | "exists"> {
  const { store, userId } = deps;
  if (await store.find(userId)) return "exists";
  const publish = deps.publish ?? (() => undefined);
  const now = deps.now();
  const thisWeek = weekMonday(now);
  const firstMonday = thisWeek - 7 * DAY_MS;
  // The cycle began on the Monday of last week, when the funding arrived.
  const at = instantOf(DEMO_FUNDING, firstMonday, now);

  await createOnboardingHandler({
    store,
    locale: deps.locale,
    now: () => at,
    newId: randomUUID,
    publish,
    readSettings: deps.readSettings,
    template: DEMO_BUDGET_TEMPLATE,
    sampleAccounts: DEMO_ACCOUNTS[deps.locale],
    sequence: DEMO_CYCLE_SEQUENCE,
  })({
    id: `demo-seed-${userId}`,
    type: "onboarding.step_completed",
    occurredAt: at.toISOString(),
    userId,
    schemaVersion: 1,
    payload: { step: "qa_templates", skipped: true },
  } as EventEnvelope);

  const draft = await store.find(userId);
  if (!draft) return "exists";
  const { cycle } = draft;
  for (const category of draft.categories) {
    const name = DEMO_BUDGET_TEMPLATE.find((c) => c.key === category.key)?.name[deps.locale];
    if (name) {
      const edit = { kind: "category_name", categoryId: category.id, name } as const;
      await store.applyPlanEdit(userId, edit, at);
    }
  }
  // The spending accounts have had their test receipt read; the penalty savings one has no mail.
  for (const account of draft.accounts.filter((a) => a.mailSender !== "")) {
    await store.confirmAccountEmail(userId, account.id, at, `demo-mail-test-${account.id}`);
  }
  const commitmentId = `demo-commitment-${cycle.id}`;
  if ((await store.approveDraft(userId, cycle.id, commitmentId, at)) !== "ok") return "exists";
  await store.markFundsAnnounced(userId);

  // Re-read: the edits above may not show in `draft` when the store hands out copies.
  const edited = await store.find(userId);
  if (!edited) return "exists";
  const transfers = buildFundRequests({
    sequence: cycle.sequence,
    accounts: edited.accounts,
    categories: edited.categories,
  });
  for (const t of transfers.filter((r) => r.requiredVnd > 0)) {
    await store.recordFunding(
      userId,
      cycle.id,
      {
        bankAccountId: t.bankAccountId,
        bankTransactionRef: `demo-funding-${cycle.id}-${t.bankAccountId}`,
        receiptId: `demo-receipt-${t.bankAccountId}`,
        amountVnd: t.requiredVnd,
        occurredAt: at.toISOString(),
        memo: t.memo,
        counterparty: null,
        fundingCode: t.memo,
      },
      at,
    );
  }
  await store.openIfFunded(userId, cycle.id, transfers, at);
  await store.markOpenedAnnounced(userId);

  for (const [index, spend] of DEMO_SPENDING.entries()) {
    const category = edited.categories.find((c) => c.shortCode === spend.shortCode)!;
    const spentAt = instantOf(spend, firstMonday, now);
    await store.recordTransaction(
      userId,
      cycle.id,
      {
        id: randomUUID(),
        cycleId: cycle.id,
        receiptId: `demo-spend-receipt-${cycle.id}-${index}`,
        bankTransactionRef: `demo-spend-${cycle.id}-${index}`,
        bankAccountId: category.bankAccountId,
        direction: "out",
        amountVnd: spend.amountVnd,
        occurredAt: spentAt.toISOString(),
        memo: spend.memo[deps.locale],
        counterparty: null,
        transactionType: "planned_transfer",
        reconciliationResult: "matched",
        categoryId: category.id,
        announced: true,
      },
      spentAt,
      // No week of this cycle is closed yet: the history is written after, already judged.
      lateSpendOptions({}),
    );
  }

  const unknownAt = instantOf(DEMO_UNKNOWN, firstMonday, now);
  // Opened through the same handler as a real unknown receipt, with the facts given here.
  await createUnknownSpendHandlers({
    store,
    now: () => unknownAt,
    newId: randomUUID,
    publish,
    readSettings: deps.readSettings,
    readReceipt: async () => ({
      bankTransactionRef: `demo-unknown-${cycle.id}`,
      bankAccountHint: DEMO_SPENDING_ACCOUNT_CODE,
      direction: "out",
      amountVnd: DEMO_UNKNOWN.amountVnd,
      occurredAt: unknownAt.toISOString(),
      memo: "",
      counterparty: null,
    }),
  }).onReceiptUnknown({
    id: `demo-unknown-${userId}`,
    type: "receipt.unknown",
    occurredAt: unknownAt.toISOString(),
    userId,
    schemaVersion: 1,
    payload: {
      receiptId: `demo-unknown-receipt-${cycle.id}`,
      templateFingerprint: "demo",
      sender: "demo",
    },
  } as EventEnvelope);

  // The receipt of a new layout waiting for confirmation: held with its facts, never booked.
  const templateAt = instantOf(DEMO_TEMPLATE_RECEIPT, firstMonday, now);
  const held = await store.find(userId);
  if (!held) return "exists";
  await store.holdReceipt(
    userId,
    heldReceiptOf(
      held,
      DEMO_TEMPLATE_RECEIPT_ID,
      templateAt,
      {
        bankTransactionRef: `demo-template-${cycle.id}`,
        bankAccountHint: DEMO_SPENDING_ACCOUNT_CODE,
        direction: "out",
        amountVnd: DEMO_TEMPLATE_RECEIPT.amountVnd,
        occurredAt: templateAt.toISOString(),
        memo: DEMO_TEMPLATE_RECEIPT.memo[deps.locale],
        counterparty: null,
      },
      DEMO_TEMPLATE_RECEIPT.shortCode,
    ),
    templateAt,
  );

  // Closed history: week 1 of this cycle and the three cycles before it (ADR 0098).
  const withCategories = await store.find(userId);
  if (!withCategories) return "exists";
  await store.seedPastCycles(userId, buildDemoHistory(withCategories, firstMonday), at);

  for (const [index, { due, ...debt }] of DEMO_DEBTS.entries()) {
    await store.openDebt(
      userId,
      {
        ...debt,
        id: `demo-debt-${cycle.id}-${index}`,
        dueAt: wallClock(due, firstMonday).toISOString(),
        // No repayment route exists yet, so the paid part is stored with the debt.
        state: debt.settledVnd > 0 ? "partially_settled" : "open",
        fundingCategoryId: null,
        openedAt: at.toISOString(),
        openedAnnounced: false,
      },
      at,
    );
  }
  await createDebtOpener({ store, now: deps.now, newId: randomUUID, publish }).announceOwed(userId);

  if (deps.menus) {
    const menus = createWeeklyMenuService({
      store,
      menus: deps.menus,
      now: deps.now,
      readSettings: deps.readSettings,
    });
    for (let weekIndex = 1; weekIndex <= cycle.weeks; weekIndex += 1) {
      await menus.generate(userId, { weekIndex, dishes: DEMO_DISHES[deps.locale] });
    }
  }
  return "seeded";
}
