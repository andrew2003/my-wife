import { describe, expect, it, vi } from "vitest";

const subscriptions = vi.hoisted(() => [] as { subject: string; queue: string }[]);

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
  it("subscribes to receipt.test_read in the budget queue group", async () => {
    vi.stubEnv("SESSION_SECRET", "x".repeat(32));
    vi.stubEnv("LOG_LEVEL", "silent");
    vi.stubEnv("PORT", "0");

    await import("../src/main");

    expect(subscriptions).toContainEqual({
      subject: expect.stringMatching(/receipt\.test_read$/),
      queue: "budget",
    });
    vi.unstubAllEnvs();
  });
});
