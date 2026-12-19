import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { SETTINGS, type EventEnvelope, type SettingKey } from "@my-wife/contracts";
import { createApp, createMemoryStore, createSignedCycleLockReader } from "../src/index";

const USER = { "x-user-id": "u1" };

/** The signed settings the contract does not store: an edit must be refused. */
const LOCKED: [SettingKey, unknown][] = [
  ["penalty.overspend_percent", 10],
  ["penalty.need_overspend_mode", "warn_only"],
  ["penalty.withdrawal_extra_percent", 0],
  ["penalty.want_deduction_order", ["0190a0a0-0000-7000-8000-0000000000a1"]],
  ["reward.clean_streak_days", 1],
  ["reward.unlock_amount_vnd", 900_000],
];

/** The contract holds the signed tiers and cap, so editing them changes nothing in the cycle. */
const OPEN: [SettingKey, unknown][] = [
  ["penalty.weekly_cap_vnd", 1_000],
  ["fault.thresholds", [{ points: 2, amountVnd: 1_000 }]],
  ["budget.cycle_total_vnd", 5_000_000],
];

async function setup(lock?: () => Promise<boolean>) {
  const events: EventEnvelope[] = [];
  const store = createMemoryStore();
  let reads = 0;
  const app = await createApp(loadConfig({ SESSION_SECRET: "s".repeat(32), LOG_LEVEL: "silent" }), {
    store,
    publish: (e) => void events.push(e),
    signedCycleLock: lock && (() => (reads++, lock())),
  });
  const put = (key: SettingKey, value: unknown) =>
    app.inject({ method: "PUT", url: "/settings", headers: USER, payload: { key, value } });
  const stored = async (key: SettingKey) => (await store.getSettingOverrides("u1"))[key];
  return { put, stored, events, reads: () => reads };
}

describe("PUT /settings during a signed cycle", () => {
  it.each(LOCKED)("refuses a change of %s and stores nothing", async (key, value) => {
    const { put, stored, events } = await setup(async () => true);
    const res = await put(key, value);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({
      ok: false,
      error: {
        code: "identity.signed_cycle_locked",
        details: { reason: "signed_cycle_locked", offer: "next_cycle" },
      },
    });
    expect(await stored(key)).toBeUndefined();
    expect(events).toEqual([]);
  });

  it.each(LOCKED)("saves %s when nothing is signed", async (key, value) => {
    const { put, stored } = await setup(async () => false);
    expect((await put(key, value)).statusCode).toBe(200);
    expect(await stored(key)).toEqual(value);
  });

  it.each(LOCKED)("answers 503 for %s when the lock cannot be read", async (key, value) => {
    const { put, stored } = await setup(async () => {
      throw new Error("rules down");
    });
    const res = await put(key, value);
    expect(res.statusCode).toBe(503);
    expect(res.json().error.code).toBe("identity.lock_unavailable");
    expect(await stored(key)).toBeUndefined();
  });

  it.each(LOCKED)("accepts the value already in force for %s", async (key) => {
    const { put, reads } = await setup(async () => true);
    expect((await put(key, SETTINGS[key].default)).statusCode).toBe(200);
    expect(reads()).toBe(0);
  });

  it.each(OPEN)("never asks about %s", async (key, value) => {
    const { put, reads } = await setup(async () => true);
    expect((await put(key, value)).statusCode).toBe(200);
    expect(reads()).toBe(0);
  });
});

describe("signed cycle lock reader", () => {
  const reader = (status: number, body: unknown) => {
    const calls: [string, RequestInit | undefined][] = [];
    const read = createSignedCycleLockReader({
      rulesUrl: () => "http://rules:4006",
      fetch: (async (url: string, init?: RequestInit) => {
        calls.push([url, init]);
        return new Response(JSON.stringify(body), { status });
      }) as typeof fetch,
    });
    return { read, calls };
  };

  it.each([true, false])("returns locked=%s as rules answers", async (locked) => {
    const { read, calls } = reader(200, { ok: true, data: { locked } });
    expect(await read("u1")).toBe(locked);
    expect(calls[0]![0]).toBe("http://rules:4006/internal/signed-cycle-lock");
    expect(calls[0]![1]?.headers).toEqual({ "x-user-id": "u1" });
  });

  it.each([
    ["an error status", 500, { ok: true, data: { locked: false } }],
    ["an error answer", 200, { ok: false, error: { code: "x" } }],
    ["no flag", 200, { ok: true, data: {} }],
  ])("throws on %s", async (_name, status, body) => {
    await expect(reader(status, body).read("u1")).rejects.toThrow();
  });
});
