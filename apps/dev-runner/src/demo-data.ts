import {
  SAMPLE_ACCOUNT_NUMBERS,
  seedDemoBudget,
  type MemorySampleBudgetStore,
  type MemoryWeeklyMenuStore,
} from "@my-wife/budget";
import type { EventEnvelope } from "@my-wife/contracts";
import type { MemoryIngestStore } from "@my-wife/ingest";
import type { PenaltyStore } from "@my-wife/rules";
import {
  seedDemoSchedule,
  seedDemoWeek,
  type PlanStore,
  type ScheduleDemoStores,
} from "@my-wife/schedule";
import { seedDemoPenalty } from "./demo-penalty";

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
  /** The ledger of `rules`; without it no penalty is seeded. */
  penalties?: PenaltyStore;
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
  if (deps.penalties) seedDemoPenalty({ store: deps.penalties, userId, now: at });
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
