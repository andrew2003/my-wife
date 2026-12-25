import { afterAll, describe, expect, it, vi } from "vitest";

const startScheduledJobs = vi.fn((_app: unknown) => () => undefined);
let app: { close(): Promise<void> } | undefined;

vi.mock("../src/scheduler", () => ({
  startScheduledJobs: (started: { close(): Promise<void> }) => {
    app = started;
    return startScheduledJobs(started);
  },
}));
vi.mock("@my-wife/service-kit", async (original) => ({
  ...(await original<typeof import("@my-wife/service-kit")>()),
  connectNats: async () => ({
    publish: () => undefined,
    drain: async () => undefined,
    isClosed: () => false,
    subscribe: () => (async function* () {})(),
  }),
  createDb: () => ({ db: {}, close: async () => undefined }),
}));
vi.mock("../src/onboarding-consumer", async (original) => ({
  ...(await original<typeof import("../src/onboarding-consumer")>()),
  startOnboardingConsumer: async () => ({ stop: async () => undefined }),
}));
vi.mock("../src/reply-consumer", () => ({
  createReplyDrainCheck: () => async () => true,
  startReplyConsumer: async () => ({ stop: async () => undefined }),
}));
vi.mock("../src/migrate", () => ({ migrate: async () => undefined }));
vi.mock("../src/uptime", async (original) => ({
  ...(await original<typeof import("../src/uptime")>()),
  startUptime: async () => ({ outages: [], beat: async () => undefined }),
}));

afterAll(async () => {
  await app?.close();
  vi.unstubAllEnvs();
});

describe("schedule main", () => {
  it("starts the scheduled jobs of the listening service", async () => {
    vi.stubEnv("SESSION_SECRET", "x".repeat(32));
    vi.stubEnv("LOG_LEVEL", "silent");
    vi.stubEnv("PORT", "0");
    await import("../src/main");
    expect(startScheduledJobs).toHaveBeenCalledTimes(1);
    expect(app).toBeDefined();
    // The wake photo sender is wired, so the wake job is not switched off.
    expect(app).toMatchObject({ sendsWakePhotoRequests: true });
  });
});
