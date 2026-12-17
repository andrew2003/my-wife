import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { EventEnvelope } from "@my-wife/contracts";
import { settleMessage, DEFAULT_REDELIVERY, type DurableMessage } from "@my-wife/service-kit";

type Handle = (msg: DurableMessage) => Promise<void>;

const handles = vi.hoisted(() => new Map<string, unknown>());
const published = vi.hoisted(() => [] as { type: string }[]);
const ledger = vi.hoisted(() => ({ store: undefined as unknown }));

// The scheduler needs Redis: it is replaced, and what main.ts hands to it is kept.
const scheduled = vi.hoisted(() => ({ run: undefined as undefined | ((now: Date) => unknown) }));
vi.mock("../src/unknown-deadline-scheduler", () => ({
  startUnknownDeadlineScheduler: (opts: { run: (now: Date) => unknown }) => {
    scheduled.run = opts.run;
    return { stop: async () => undefined };
  },
}));

vi.mock("@my-wife/service-kit", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@my-wife/service-kit")>()),
  connectNats: async () => ({
    subscribe: () => (async function* () {})(),
    publish: (_subject: string, body: string) => {
      published.push(JSON.parse(body) as { type: string });
    },
    drain: async () => undefined,
    isClosed: () => false,
  }),
  ensureStream: async () => undefined,
  startDurableConsumer: async (opts: { durable: string; handle: unknown }) => {
    handles.set(opts.durable, opts.handle);
    return { stop: async () => undefined };
  },
}));

// The container keeps the ledger in PostgreSQL; this test has no database.
vi.mock("../src/drizzle-ledger", async () => {
  const { MemorySampleBudgetStore } = await import("../src/onboarding");
  const store = new MemorySampleBudgetStore();
  ledger.store = store;
  return { openBudgetStore: async () => ({ store, close: async () => undefined }) };
});

const USER = "u-main";
const NOW = new Date();

const envelope = (type: string, id: string, payload: object) =>
  ({
    id,
    type,
    occurredAt: NOW.toISOString(),
    userId: USER,
    schemaVersion: 1,
    payload,
  }) as unknown as EventEnvelope;

const unknown = (receiptId: string) =>
  envelope("receipt.unknown", `ev-${receiptId}`, {
    receiptId,
    templateFingerprint: "f",
    sender: "bank",
  });

/** Reads the user rejected since. */
const rejected = new Set<string>();

/** Ingest has the facts of `r-known` only. */
const ingest: typeof fetch = async (url) => {
  if (rejected.has(String(url).split("/").at(-1)!)) {
    const error = { code: "ingest.receipt_rejected" };
    return new Response(JSON.stringify({ ok: false, error }), { status: 404 });
  }
  if (String(url) !== "http://ingest.test/receipts/r-known") {
    return new Response(JSON.stringify({ ok: false }), { status: 404 });
  }
  return new Response(
    JSON.stringify({
      ok: true,
      data: {
        state: "needs_confirmation",
        receipt: {
          receiptId: "r-known",
          bankTransactionRef: "FT-MAIN",
          bankAccountHint: "MAIN",
          direction: "out",
          amountVnd: 90_000,
          currency: "VND",
          counterparty: null,
          memo: "x",
          occurredAt: NOW.toISOString(),
          source: "llm",
          fxProvisional: false,
        },
      },
    }),
  );
};

/** Delivers as the JetStream consumer does and reports what the server was told. */
async function deliver(event: EventEnvelope) {
  const told: string[] = [];
  const msg: DurableMessage = {
    subject: event.type,
    data: new Uint8Array(),
    string: () => JSON.stringify(event),
    info: { deliveryCount: 1, streamSequence: 1 },
    ack: () => void told.push("ack"),
    nak: () => void told.push("nak"),
    working: () => undefined,
  };
  await settleMessage(msg, {
    handle: handles.get("budget-receipt-unknown") as Handle,
    deadLetter: async () => void told.push("dead"),
    policy: DEFAULT_REDELIVERY,
    log: { warn: () => {}, error: () => {} },
  });
  return told;
}

describe("budget container reads unknown receipts (#993)", () => {
  beforeAll(async () => {
    vi.stubEnv("SESSION_SECRET", "x".repeat(32));
    vi.stubEnv("LOG_LEVEL", "silent");
    vi.stubEnv("PORT", "0");
    vi.stubEnv("INGEST_URL", "http://ingest.test");
    vi.stubGlobal("fetch", ingest);
    await import("../src/main");

    const { createOnboardingHandler } = await import("../src/onboarding");
    const store = ledger.store as InstanceType<
      typeof import("../src/onboarding").MemorySampleBudgetStore
    >;
    let n = 0;
    await createOnboardingHandler({
      sampleAccounts: true,
      store,
      locale: "en",
      now: () => NOW,
      newId: () => `id-${++n}`,
      publish: () => undefined,
    })(envelope("onboarding.step_completed", "e0", { step: "qa_templates", skipped: true }));
    const { cycle } = (await store.find(USER))!;
    await store.approveDraft(USER, cycle.id, "contract-1", NOW);
    await store.openIfFunded(USER, cycle.id, [], NOW);
  });
  afterAll(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  const anomalies = async () =>
    (await (ledger.store as import("../src/onboarding").SampleBudgetStore).find(USER))!.anomalies;

  it("keeps the event unacknowledged while the receipt cannot be read", async () => {
    expect(await deliver(unknown("r-missing"))).toEqual(["nak"]);
    expect(await anomalies()).toEqual([]);
  });

  it("reads the receipt, opens the anomaly and question, then acknowledges", async () => {
    expect(await deliver(unknown("r-known"))).toEqual(["ack"]);

    expect(await anomalies()).toMatchObject([
      { receiptId: "r-known", state: "open", receipt: { amountVnd: 90_000 } },
    ]);
    expect(published.map((e) => e.type)).toEqual(["anomaly.opened", "ask.budget_category"]);
  });

  it("gives the scheduler the job that books unknown spend past its deadline", async () => {
    await scheduled.run!(new Date(Date.now() + 48 * 3_600_000));

    expect(await anomalies()).toMatchObject([{ state: "resolved", resolvedByDeadline: true }]);
    expect(published.map((e) => e.type)).toContain("anomaly.resolved");
  });

  it("books nothing when ingest says the user rejected the read (#1020)", async () => {
    const store = ledger.store as import("../src/onboarding").MemorySampleBudgetStore;
    const [first] = await anomalies();
    Object.assign((await store.find(USER))!.anomalies[0]!, {
      ...first,
      state: "open",
      resolvedByDeadline: false,
      transactionId: null,
    });
    (await store.find(USER))!.transactions.length = 0;
    rejected.add("r-known");
    await scheduled.run!(new Date(Date.now() + 48 * 3_600_000));
    rejected.clear();

    expect(await anomalies()).toMatchObject([
      { state: "resolved", closedReason: "receipt_rejected", transactionId: null },
    ]);
    expect((await store.find(USER))!.transactions).toEqual([]);
  });
});
