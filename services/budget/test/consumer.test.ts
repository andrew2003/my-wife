import { describe, expect, it, vi } from "vitest";
import type { EventEnvelope } from "@my-wife/contracts";
import {
  createSettingsReader,
  RECEIPT_SUBJECT,
  runEventConsumer,
  runOnboardingConsumer,
} from "../src/consumer";

const envelope = (type: string, payload: unknown) =>
  JSON.stringify({
    id: "e1",
    type,
    occurredAt: "2026-03-02T09:00:00Z",
    userId: "u1",
    schemaVersion: 1,
    payload,
  });

function run(messages: string[], prefix = "wt1") {
  const subscribed: { subject: string; queue: string }[] = [];
  const handled: EventEnvelope[] = [];
  const log = { warn: vi.fn(), error: vi.fn() };
  const nats = {
    subscribe(subject: string, opts: { queue: string }) {
      subscribed.push({ subject, queue: opts.queue });
      return (async function* () {
        for (const m of messages) yield { string: () => m };
      })();
    },
  };
  const done = runOnboardingConsumer({
    nats,
    prefix,
    log,
    handler: async (e) => {
      handled.push(e);
    },
  });
  return { done, subscribed, handled, log };
}

describe("onboarding consumer", () => {
  it("subscribes under the subject prefix in a queue group", async () => {
    const { done, subscribed } = run([]);
    await done;
    expect(subscribed).toEqual([{ subject: "wt1.onboarding.step_completed", queue: "budget" }]);
  });

  it("uses the bare subject without a prefix", async () => {
    const { done, subscribed } = run([], "");
    await done;
    expect(subscribed[0]!.subject).toBe("onboarding.step_completed");
  });

  it("passes a valid parsed event to the handler", async () => {
    const { done, handled } = run([
      envelope("onboarding.step_completed", { step: "qa_templates", skipped: true }),
    ]);
    await done;
    expect(handled).toHaveLength(1);
    expect(handled[0]).toMatchObject({ type: "onboarding.step_completed", userId: "u1" });
  });

  it.each([
    { name: "invalid payload", raw: envelope("onboarding.step_completed", { step: "nope" }) },
    { name: "unknown type", raw: envelope("something.else", {}) },
    { name: "other known type", raw: envelope("user.activated", {}) },
    { name: "malformed json", raw: "{not json" },
  ])("drops $name and keeps consuming", async ({ raw }) => {
    const good = envelope("onboarding.step_completed", { step: "qa_templates", skipped: false });
    const { done, handled } = run([raw, good]);
    await done;
    expect(handled).toHaveLength(1);
  });

  it("logs a handler failure and continues", async () => {
    const log = { warn: vi.fn(), error: vi.fn() };
    const good = envelope("onboarding.step_completed", { step: "qa_templates", skipped: false });
    let calls = 0;
    await runOnboardingConsumer({
      prefix: "",
      log,
      nats: {
        subscribe: () =>
          (async function* () {
            yield { string: () => good };
            yield { string: () => good };
          })(),
      },
      handler: async () => {
        calls += 1;
        if (calls === 1) throw new Error("boom");
      },
    });
    expect(calls).toBe(2);
    expect(log.error).toHaveBeenCalledTimes(1);
  });
});

describe("settings reader", () => {
  const ok = (values: unknown) =>
    ({ ok: true, json: async () => ({ ok: true, data: { values } }) }) as Response;

  it("reads values from identity with the user header", async () => {
    const fetchFn = vi.fn(async (_url: string, _init?: unknown) => ok({ "budget.cycle_weeks": 2 }));
    const read = createSettingsReader({ identityUrl: "http://id", fetchFn: fetchFn as never });
    expect(await read("u1")).toEqual({ "budget.cycle_weeks": 2 });
    expect(fetchFn).toHaveBeenCalledWith("http://id/settings", { headers: { "x-user-id": "u1" } });
  });

  it.each([
    { name: "http error", fetchFn: async () => ({ ok: false }) as Response },
    { name: "network failure", fetchFn: async () => Promise.reject(new Error("down")) },
    { name: "bad body", fetchFn: async () => ({ ok: true, json: async () => ({}) }) as Response },
  ])("returns {} on $name", async ({ fetchFn }) => {
    const read = createSettingsReader({ identityUrl: "http://id", fetchFn: fetchFn as never });
    expect(await read("u1")).toEqual({});
  });
});

describe("settings reader, strict", () => {
  it.each([
    { name: "http error", fetchFn: async () => ({ ok: false }) as Response },
    { name: "network failure", fetchFn: async () => Promise.reject(new Error("down")) },
    { name: "bad body", fetchFn: async () => ({ ok: true, json: async () => ({}) }) as Response },
  ])("throws on $name so the caller can retry", async ({ fetchFn }) => {
    const read = createSettingsReader({
      identityUrl: "http://id",
      fetchFn: fetchFn as never,
      strict: true,
    });
    await expect(read("u1")).rejects.toThrow();
  });
});

describe("event consumer retry", () => {
  const msg = (e: unknown) => ({ string: () => JSON.stringify(e) });
  it("retries a failing handler after the configured delays", async () => {
    const e = {
      id: "e1",
      type: "onboarding.step_completed",
      occurredAt: "2026-03-02T09:00:00Z",
      userId: "u1",
      schemaVersion: 1,
      payload: { step: "qa_templates", skipped: false },
    };
    let calls = 0;
    const sleeps: number[] = [];
    await runEventConsumer({
      prefix: "wt1",
      type: "onboarding.step_completed",
      log: { warn: vi.fn(), error: vi.fn() },
      retryDelaysMs: [10, 20],
      sleep: async (ms) => void sleeps.push(ms),
      nats: {
        subscribe: () =>
          (async function* () {
            yield msg(e);
          })(),
      },
      handler: async () => {
        if (++calls < 3) throw new Error("identity down");
      },
    });
    expect(calls).toBe(3);
    expect(sleeps).toEqual([10, 20]);
  });
});

describe("receipt consumer", () => {
  it("subscribes to receipt.parsed in the budget queue group and drops other types", async () => {
    const subscribed: { subject: string; queue: string }[] = [];
    const handled: EventEnvelope[] = [];
    await runEventConsumer({
      prefix: "wt1",
      type: RECEIPT_SUBJECT,
      log: { warn: vi.fn(), error: vi.fn() },
      nats: {
        subscribe(subject, opts) {
          subscribed.push({ subject, queue: opts.queue });
          return (async function* () {
            yield {
              string: () =>
                envelope("onboarding.step_completed", { step: "qa_templates", skipped: true }),
            };
          })();
        },
      },
      handler: async (e) => {
        handled.push(e);
      },
    });
    expect(subscribed).toEqual([{ subject: "wt1.receipt.parsed", queue: "budget" }]);
    expect(handled).toEqual([]);
  });
});
