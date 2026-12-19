import {
  SAMPLE_ACCOUNT_NUMBERS,
  demoHistoryWeekFaults,
  seedDemoBudget,
  type MemorySampleBudgetStore,
  type MemoryWeeklyMenuStore,
} from "@my-wife/budget";
import type { EventEnvelope } from "@my-wife/contracts";
import type { BankMailStore, MemoryIngestStore } from "@my-wife/ingest";
import {
  type ContractStore,
  type CycleContractStore,
  type FaultStore,
  type PenaltyDebtStore,
  type PenaltyStore,
  type RewardStore,
  type WeeklyPenaltyStore,
} from "@my-wife/rules";
import {
  seedDemoSchedule,
  seedDemoWeek,
  type PlanStore,
  type ScheduleDemoStores,
} from "@my-wife/schedule";
import {
  DEMO_FAULT_SETTINGS,
  DEMO_PAID_PENALTY_RECEIPT_ID,
  demoFaultIdsOfWeek,
  seedDemoContract,
  seedDemoFaults,
  seedDemoPenaltyDebts,
  seedDemoRewards,
} from "./demo-faults";
import { DEMO_BANK_SENDER, DEMO_BANK_SENDER_KEY } from "./demo-bank-mail";
import { seedDemoTemplateReceipt, seedDemoUnknownReceipt } from "./demo-unusual";
import {
  DEMO_PAID_PENALTY_CODE,
  DEMO_PAID_PENALTY_VND,
  DEMO_PENALTY_VND,
  demoDuePenaltyId,
  demoDuePenaltyWeek,
  demoPaidPenaltyId,
  demoPaidPenaltyWeek,
  seedDemoPaidPenalty,
  seedDemoPenalty,
} from "./demo-penalty";

/** Id of the demo receipt; the all-screens test opens `/receipts/<this id>`. */
export const DEMO_RECEIPT_ID = "0190a0a0-0000-7000-8000-00000000f001";

/** Made-up number of the demo spending account; the real number on the canvas never enters git. */
export const DEMO_BANK_ACCOUNT_NUMBER = SAMPLE_ACCOUNT_NUMBERS.spending;

const DAY_MS = 86_400_000;

/** Monday (UTC) of the week that contains `at`, as `YYYY-MM-DD`. */
function mondayOf(at: Date): string {
  const day = (at.getUTCDay() + 6) % 7;
  return new Date(at.getTime() - day * DAY_MS).toISOString().slice(0, 10);
}

export interface DemoDataDeps {
  userId: string;
  now: () => Date;
  locale: "vi" | "en";
  budget: { store: MemorySampleBudgetStore; menus: MemoryWeeklyMenuStore };
  planStore: PlanStore;
  /** Schedule storage ports; without them only an empty current week is seeded. */
  schedule?: ScheduleDemoStores;
  receipts: MemoryIngestStore;
  /** Bank-mail settings of `ingest`; without it no account has a read test. */
  bankMail?: BankMailStore;
  /** The ledger of `rules`; without it no penalty is seeded. */
  penalties?: PenaltyStore;
  /** The weekly results of `rules`; without it the seeded history weeks carry no fault points. */
  weeklyPenalties?: WeeklyPenaltyStore;
  /**
   * The stores of `rules` behind the faults and penalties tab: without `faults` no fault is
   * seeded, and each of the others is skipped when absent.
   */
  faults?: FaultStore;
  penaltyDebts?: PenaltyDebtStore;
  rewards?: RewardStore;
  contracts?: ContractStore;
  cycleContracts?: CycleContractStore;
  /** Receives the events the budget seed publishes (the services may not be listening yet). */
  publish?: (event: EventEnvelope) => void | Promise<void>;
}

/**
 * Gives the demo user data behind every read path the web opens, so each screen renders
 * without a 4xx: a running cycle with weekly menus, one due penalty, a current week with the Schedule artboard sample data and one parsed receipt.
 * Each part is idempotent.
 */
export async function seedDemoData(deps: DemoDataDeps): Promise<void> {
  const { userId } = deps;
  const at = deps.now();
  await seedDemoBudget({
    store: deps.budget.store,
    menus: deps.budget.menus,
    userId,
    now: deps.now,
    locale: deps.locale,
    publish: deps.publish,
  });
  if (deps.weeklyPenalties) {
    await seedDemoWeeklyPenalties({ store: deps.weeklyPenalties, userId, now: at });
  }
  if (deps.penalties) {
    seedDemoPenalty({ store: deps.penalties, userId, now: at });
    await seedDemoPaidPenalty({ store: deps.penalties, userId, now: at });
  }
  await seedDemoFaultsTab(deps, at);
  const budgetRecord = await deps.budget.store.find(userId);
  if (budgetRecord) {
    if (deps.bankMail) await seedDemoBankSettings(deps.bankMail, budgetRecord, userId, at);
    await seedDemoTemplateReceipt({ store: deps.receipts, userId, record: budgetRecord, now: at });
    await seedDemoUnknownReceipt({ store: deps.receipts, userId, record: budgetRecord, now: at });
  }
  const week = { store: deps.planStore, userId, firstDay: mondayOf(at) };
  if (deps.schedule) {
    seedDemoSchedule({
      ...week,
      stores: deps.schedule,
      now: deps.now,
      locale: deps.locale,
      weekId: `demo-week-${userId}`,
    });
  } else {
    seedDemoWeek({ ...week, newId: () => `demo-week-${userId}` });
  }
  if (!(await deps.receipts.findById(DEMO_RECEIPT_ID))) {
    await deps.receipts.save({
      id: DEMO_RECEIPT_ID,
      userId,
      state: "parsed",
      messageId: null,
      sender: null,
      sizeBytes: 0,
      receivedAt: at.toISOString(),
      dkimResult: "pass",
      source: "parser",
      bankTransactionRef: "demo-receipt-ref",
      fields: {
        bankTransactionRef: "demo-receipt-ref",
        bankAccountHint: DEMO_BANK_ACCOUNT_NUMBER.slice(-4),
        direction: "out",
        amountVnd: 50_000,
        currency: "VND",
        counterparty: null,
        memo: "demo",
        occurredAt: at.toISOString(),
      },
    });
  }
}

/** A read test for every demo account that expects bank mail. A repeat changes nothing. */
async function seedDemoBankSettings(
  store: BankMailStore,
  record: NonNullable<Awaited<ReturnType<MemorySampleBudgetStore["find"]>>>,
  userId: string,
  at: Date,
): Promise<void> {
  for (const account of record.accounts) {
    if (account.mailSender !== DEMO_BANK_SENDER) continue;
    if (await store.find(userId, account.id)) continue;
    await store.save({
      userId,
      bankAccountId: account.id,
      bankBin: account.bankBin,
      senderKey: DEMO_BANK_SENDER_KEY,
      senderAddress: DEMO_BANK_SENDER,
      bankAccountHint: account.accountNumber.slice(-4),
      expectMail: true,
      testState: "read",
      testStartedAt: at.toISOString(),
      testReadAt: at.toISOString(),
    });
  }
}

/**
 * The rest of the faults and penalties tab (MW-489): the 13 faults, how the two penalties were
 * taken from the `want` categories, the signed contract and the clean-streak reward. Category
 * ids come from the cycle the budget seed opened. Each part is idempotent.
 */
async function seedDemoFaultsTab(deps: DemoDataDeps, at: Date): Promise<void> {
  const { userId } = deps;
  const record = await deps.budget.store.find(userId);
  const category = (code: string) => record?.categories.find((c) => c.shortCode === code)?.id;
  if (deps.faults) {
    await seedDemoFaults({ store: deps.faults, userId, now: at, locale: deps.locale });
  }
  const eatingOut = category("AN");
  const entertainment = category("GT");
  if (deps.penaltyDebts && eatingOut && entertainment) {
    await seedDemoPenaltyDebts({
      store: deps.penaltyDebts,
      userId,
      at,
      penalties: [
        {
          penaltyId: demoPaidPenaltyId(demoPaidPenaltyWeek(at)),
          categoryId: eatingOut,
          amountVnd: DEMO_PAID_PENALTY_VND,
        },
        {
          penaltyId: demoDuePenaltyId(at),
          categoryId: entertainment,
          amountVnd: DEMO_PENALTY_VND,
        },
      ],
    });
  }
  if (deps.rewards) {
    await seedDemoRewards({
      store: deps.rewards,
      userId,
      now: at,
      categoryId: entertainment ?? null,
      faultIds: demoFaultIdsOfWeek(at, demoDuePenaltyWeek(at)),
    });
  }
  if (deps.contracts && deps.cycleContracts && record) {
    await seedDemoContract({
      contracts: deps.contracts,
      cycleContracts: deps.cycleContracts,
      userId,
      cycleId: record.cycle.id,
      cycleFirstDay: record.cycle.firstDay,
      contractId: `demo-commitment-${record.cycle.id}`,
    });
  }
  // The made-up receipt that paid the penalty of week 19 - 25/10, into the penalty savings account.
  if (!(await deps.receipts.findById(DEMO_PAID_PENALTY_RECEIPT_ID))) {
    const penaltyAccount = record?.accounts.find((a) => a.kind === "penalty_savings");
    await deps.receipts.save({
      id: DEMO_PAID_PENALTY_RECEIPT_ID,
      userId,
      state: "parsed",
      messageId: null,
      sender: null,
      sizeBytes: 0,
      receivedAt: instantOfPayment(at),
      dkimResult: "pass",
      source: "parser",
      bankTransactionRef: "demo-penalty-payment-ref",
      fields: {
        bankTransactionRef: "demo-penalty-payment-ref",
        bankAccountHint: (
          penaltyAccount?.accountNumber ?? SAMPLE_ACCOUNT_NUMBERS.penalty_savings
        ).slice(-4),
        direction: "in",
        amountVnd: DEMO_PAID_PENALTY_VND,
        currency: "VND",
        counterparty: null,
        memo: DEMO_PAID_PENALTY_CODE,
        occurredAt: instantOfPayment(at),
      },
    });
  }
}

/** 10:20 local time on 01/11, two weeks after the week that earned the penalty began. */
function instantOfPayment(now: Date): string {
  const first = Date.parse(`${demoPaidPenaltyWeek(now)}T00:00:00.000Z`);
  return new Date(first + 13 * DAY_MS + 3 * 3_600_000 + 20 * 60_000).toISOString();
}

/**
 * Stores the weekly results of `rules` for the weeks the budget seed closed with fault points, so
 * the History tab reads the same story from both services (ADR 0098). A repeat changes nothing.
 */
export async function seedDemoWeeklyPenalties(deps: {
  store: WeeklyPenaltyStore;
  userId: string;
  now: Date;
}): Promise<void> {
  const thresholds = DEMO_FAULT_SETTINGS["fault.thresholds"];
  const dueWeek = demoDuePenaltyWeek(deps.now);
  for (const week of demoHistoryWeekFaults(deps.now)) {
    await deps.store.insertOnce(deps.userId, {
      id: `demo-weekly-penalty-${week.firstDay}`,
      weekId: `demo-week-${week.firstDay}`,
      firstDay: week.firstDay,
      sourceEventId: `demo-week-closed-${week.firstDay}`,
      computedAt: deps.now.toISOString(),
      points: week.points,
      faultIds: demoFaultIdsOfWeek(deps.now, week.firstDay),
      thresholds,
      weeklyCapVnd: DEMO_FAULT_SETTINGS["penalty.weekly_cap_vnd"],
      carriedInVnd: 0,
      rawPenaltyVnd: week.penaltyVnd,
      issuedVnd: week.penaltyVnd,
      carryOutVnd: 0,
      penaltyId:
        week.penaltyVnd === 0
          ? null
          : week.firstDay === dueWeek
            ? demoDuePenaltyId(deps.now)
            : demoPaidPenaltyId(week.firstDay),
    });
  }
}
