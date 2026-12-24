import { describe, expect, it, vi } from "vitest";

const subscriptions = vi.hoisted(() => [] as { subject: string; queue: string }[]);
const durable = vi.hoisted(() => [] as { filterSubject: string; durable: string }[]);

// The scheduler needs Redis; main-unknown-receipt.test.ts checks what main.ts hands to it.
vi.mock("../src/unknown-deadline-scheduler", () => ({
  startUnknownDeadlineScheduler: () => ({ stop: async () => undefined }),
}));

vi.mock("@my-wife/service-kit", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@my-wife/service-kit")>()),
  connectNats: async () => ({
    subscribe: (subject: string, opts: { queue: string }) => {
      subscriptions.push({ subject, queue: opts.queue });
      return (async function* () {})();
    },
    publish: () => undefined,
    drain: async () => undefined,
    isClosed: () => false,
  }),
  ensureStream: async () => undefined,
  startDurableConsumer: async (opts: { filterSubject: string; durable: string }) => {
    durable.push({ filterSubject: opts.filterSubject, durable: opts.durable });
    return { stop: async () => undefined };
  },
}));

// The container keeps the ledger in PostgreSQL; this test has no database.
vi.mock("../src/drizzle-ledger", async () => {
  const { MemorySampleBudgetStore } = await import("../src/onboarding");
  return {
    openBudgetStore: async () => ({
      store: new MemorySampleBudgetStore(),
      close: async () => undefined,
    }),
  };
});

describe("budget container (#950)", () => {
  it("consumes the receipt events from durable consumers", async () => {
    vi.stubEnv("SESSION_SECRET", "x".repeat(32));
    vi.stubEnv("LOG_LEVEL", "silent");
    vi.stubEnv("PORT", "0");

    await import("../src/main");

    for (const name of ["parsed", "test_read", "unknown"]) {
      expect(durable).toContainEqual({
        filterSubject: expect.stringMatching(new RegExp(`receipt\\.${name}$`)),
        durable: `budget-receipt-${name}`,
      });
    }
    // A second, core subscription would handle each receipt twice.
    expect(subscriptions.filter((s) => s.subject.includes("receipt."))).toEqual([]);
    vi.unstubAllEnvs();
  });

  // MW-644: the periods are kept, so one declared while budget is down is delivered later.
  it("consumes special-mode periods from the stream rules owns", async () => {
    vi.stubEnv("SESSION_SECRET", "x".repeat(32));
    vi.stubEnv("LOG_LEVEL", "silent");
    vi.stubEnv("PORT", "0");

    await import("../src/main");

    expect(durable).toContainEqual({
      filterSubject: expect.stringMatching(/special_mode\.started$/),
      durable: "budget-special-mode",
    });
    vi.unstubAllEnvs();
  });
});
