import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import { connectNats, subject, type RedeliveryPolicy } from "@my-wife/service-kit";
import { createApp } from "../src/app";
import { createOnboardingHandler, MemorySampleBudgetStore } from "../src/onboarding";
import {
  deadReceiptStream,
  ensureReceiptStreams,
  receiptStream,
  startReceiptConsumers,
} from "../src/receipt-stream";

const NOW = new Date("2026-03-05T10:00:00.000Z");
const USER = "u-stream";
const url = process.env.NATS_URL;
const policy: RedeliveryPolicy = { ackWaitMs: 5_000, maxDeliveries: 4, backoffMs: [50] };
const log = { warn: () => {}, error: () => {} };

const envelope = (type: string, id: string, payload: object) =>
  ({
    id,
    type,
    occurredAt: NOW.toISOString(),
    userId: USER,
    schemaVersion: 1,
    payload,
  }) as unknown as EventEnvelope;

const parsed = (ref: string) =>
  envelope("receipt.parsed", `ev-${ref}`, {
    receiptId: `r-${ref}`,
    bankTransactionRef: ref,
    bankAccountHint: "MAIN",
    direction: "out",
    amountVnd: 120_000,
    currency: "VND",
    counterparty: null,
    memo: "AN",
    occurredAt: NOW.toISOString(),
    source: "parser",
    fxProvisional: false,
  });

async function runningStore() {
  const store = new MemorySampleBudgetStore();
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
  return store;
}

async function until(check: () => Promise<boolean> | boolean) {
  const deadline = Date.now() + 8_000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("condition not reached");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

// Runs against the shared stack under its own subject prefix; skipped only without NATS_URL.
describe.skipIf(!url)("durable receipt events (NATS JetStream)", () => {
  let nats: Awaited<ReturnType<typeof connectNats>>;
  const prefixes: string[] = [];
  const stops: (() => Promise<void>)[] = [];
  let run = 0;

  beforeAll(async () => {
    nats = await connectNats(url!, "budget-test");
  });
  afterEach(async () => {
    for (const stop of stops.splice(0)) await stop();
  });
  afterAll(async () => {
    const jsm = await nats.jetstreamManager();
    for (const prefix of prefixes) {
      await jsm.streams.delete(receiptStream(prefix)).catch(() => undefined);
      await jsm.streams.delete(deadReceiptStream(prefix)).catch(() => undefined);
    }
    await nats.drain();
  });

  /** The stream exists, as after the compose one-shot, but budget has never consumed. */
  async function setUp() {
    const prefix = `t986_${process.pid}_${Date.now()}_${++run}`;
    prefixes.push(prefix);
    await ensureReceiptStreams(nats, prefix);
    return prefix;
  }

  /** The publisher side as `ingest` does it: a plain core NATS publish and flush. */
  async function publish(prefix: string, event: EventEnvelope | string, type?: string) {
    const name = typeof event === "string" ? type! : event.type;
    const body = typeof event === "string" ? event : JSON.stringify(event);
    nats.publish(subject(prefix, name), body);
    await nats.flush();
  }

  async function startBudget(
    prefix: string,
    store: MemorySampleBudgetStore,
    published: EventEnvelope[] = [],
    onPublish: (e: EventEnvelope) => void = () => {},
  ) {
    const app = await createApp(
      loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" }),
      {
        store,
        now: () => NOW,
        publish: (e) => {
          onPublish(e);
          published.push(e);
        },
        readReceipt: async () => ({
          direction: "out",
          amountVnd: 90_000,
          bankAccountHint: "MAIN",
          bankTransactionRef: "FT-UNKNOWN",
          occurredAt: NOW.toISOString(),
          memo: "x",
          counterparty: null,
        }),
      },
    );
    await app.ready();
    const consumers = await startReceiptConsumers({
      nats,
      prefix,
      policy,
      log,
      handlers: {
        "receipt.parsed": app.onReceiptParsed,
        "receipt.test_read": app.onTestRead,
        "receipt.unknown": app.onReceiptUnknown,
        "receipt.failed": app.onReceiptFailed,
      },
    });
    let stopped = false;
    const stop = async () => {
      if (stopped) return;
      stopped = true;
      await consumers.stop();
      await app.close();
    };
    stops.push(stop);
    return stop;
  }

  const bookings = async (store: MemorySampleBudgetStore, ref: string) => {
    const record = (await store.find(USER))!;
    return record.transactions.filter((t) => t.bankTransactionRef === ref);
  };
  const info = async (prefix: string) => {
    const jsm = await nats.jetstreamManager();
    return jsm.consumers.info(receiptStream(prefix), "budget-receipt-parsed");
  };
  const settled = async (prefix: string) => {
    const state = await info(prefix);
    return state.num_pending === 0 && state.num_ack_pending === 0;
  };
  const dead = async (prefix: string) => {
    const jsm = await nats.jetstreamManager();
    return (await jsm.streams.info(deadReceiptStream(prefix))).state.messages;
  };

  it("books an expense published while budget never started, exactly once", async () => {
    const prefix = await setUp();
    await publish(prefix, parsed("FT-DOWN"));
    await publish(prefix, parsed("FT-DOWN"));
    const store = await runningStore();
    const events: EventEnvelope[] = [];
    await startBudget(prefix, store, events);
    await until(() => settled(prefix));
    expect(await bookings(store, "FT-DOWN")).toHaveLength(1);
    expect(events.filter((e) => e.type === "txn.recorded")).toHaveLength(1);
  });

  it("delivers what was published while budget was stopped, without replaying", async () => {
    const prefix = await setUp();
    const store = await runningStore();
    const events: EventEnvelope[] = [];
    const stop = await startBudget(prefix, store, events);
    await publish(prefix, parsed("FT-BEFORE"));
    await until(async () => (await bookings(store, "FT-BEFORE")).length === 1);
    await until(() => settled(prefix));
    await stop();
    await publish(prefix, parsed("FT-AFTER"));
    await startBudget(prefix, store, events);
    await until(async () => (await bookings(store, "FT-AFTER")).length === 1);
    await until(() => settled(prefix));
    expect(events.filter((e) => e.type === "txn.recorded")).toHaveLength(2);
    expect((await info(prefix)).delivered.consumer_seq).toBe(2);
  });

  it.each([
    ["before anything is booked", "record"],
    ["after booking, before the announcement", "publish"],
  ])("books once when the handler fails %s", async (_name, failing) => {
    const prefix = await setUp();
    const store = await runningStore();
    let failures = 2;
    const failOnce = () => {
      if (failures-- > 0) throw new Error("temporarily unavailable");
    };
    if (failing === "record") {
      const record = store.recordTransaction.bind(store);
      store.recordTransaction = async (...args) => {
        failOnce();
        return record(...args);
      };
    }
    const events: EventEnvelope[] = [];
    await startBudget(prefix, store, events, (e) => {
      if (failing === "publish" && e.type === "txn.recorded") failOnce();
    });
    await publish(prefix, parsed("FT-FAIL"));
    await until(() => events.some((e) => e.type === "txn.recorded"));
    await until(() => settled(prefix));
    expect(await bookings(store, "FT-FAIL")).toHaveLength(1);
    const audit = (await store.find(USER))!.audit;
    expect(audit.filter((a) => a.action === "transaction_recorded")).toHaveLength(1);
    expect(events.filter((e) => e.type === "txn.recorded")).toHaveLength(1);
    expect(await dead(prefix)).toBe(0);
  });

  it("sets poison messages aside without blocking the next expense", async () => {
    const prefix = await setUp();
    const store = await runningStore();
    const record = store.recordTransaction.bind(store);
    store.recordTransaction = async (...args) => {
      if (args[2].bankTransactionRef === "FT-POISON") throw new Error("always");
      return record(...args);
    };
    await startBudget(prefix, store);
    await publish(prefix, "not json", "receipt.parsed");
    await publish(prefix, parsed("FT-POISON"));
    await publish(prefix, parsed("FT-GOOD"));
    await until(async () => (await bookings(store, "FT-GOOD")).length === 1);
    await until(async () => (await dead(prefix)) === 2);
    await until(() => settled(prefix));
    const jsm = await nats.jetstreamManager();
    const kept = await jsm.streams.getMessage(deadReceiptStream(prefix), {
      last_by_subj: subject(prefix, "dead.budget.receipt.parsed"),
    });
    expect(JSON.parse(kept.string())).toEqual(parsed("FT-POISON"));
    expect(await bookings(store, "FT-POISON")).toHaveLength(0);
  });

  it("delivers the test read and the unknown receipt published while budget was down", async () => {
    const prefix = await setUp();
    const store = await runningStore();
    const account = (await store.find(USER))!.accounts[0]!;
    await publish(
      prefix,
      envelope("receipt.test_read", "ev-test", {
        receiptId: "r-test",
        bankAccountId: account.id,
        bankAccountHint: "MAIN",
        sender: "info@bank.example",
      }),
    );
    await publish(
      prefix,
      envelope("receipt.unknown", "ev-unknown", {
        receiptId: "r-unknown",
        templateFingerprint: "fp",
        sender: "info@bank.example",
      }),
    );
    await startBudget(prefix, store);
    await until(async () => {
      const state = (await store.find(USER))!;
      return (
        state.accounts[0]!.emailNotificationsConfirmed === true && state.anomalies.length === 1
      );
    });
  });

  it("creates the streams again without error or loss", async () => {
    const prefix = await setUp();
    await publish(prefix, parsed("FT-KEPT"));
    await ensureReceiptStreams(nats, prefix);
    const jsm = await nats.jetstreamManager();
    expect((await jsm.streams.info(receiptStream(prefix))).state.messages).toBe(1);
  });
});
