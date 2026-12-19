import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { createApp } from "../src/app";
import { createSigningGate } from "../src/budget-readers";
import { InMemoryContractStore, type SigningGate } from "../src/contract";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const headers = { "x-user-id": "u1" };
const CYCLE = "22222222-2222-4222-8222-222222222222";
const NOW = new Date("2026-03-05T10:00:00Z");

let app: Awaited<ReturnType<typeof createApp>> | undefined;
afterEach(async () => {
  await app?.close();
});

async function setup(refusal?: Awaited<ReturnType<SigningGate["begin"]>>, broken = false) {
  const store = new InMemoryContractStore();
  const calls: unknown[][] = [];
  const state = { refusal, failSummary: broken };
  app = await createApp(config, {
    contractStore: store,
    now: () => NOW,
    signingGate: {
      begin: async (userId, cycleId) => {
        calls.push(["begin", userId, cycleId]);
        return state.refusal;
      },
      end: async (userId, cycleId, contract) => {
        calls.push(["end", userId, cycleId, contract?.id ?? null]);
      },
    },
    readContractSettings: async () => {
      if (state.failSummary) throw new Error("identity down");
      return {
        thresholds: [{ points: 3, amountVnd: 10_000 }],
        weeklyCapVnd: 90_000,
        unlock: { date: "2027-03-31" },
      };
    },
  });
  const sign = () =>
    app!.inject({ method: "POST", url: "/contracts/sign", headers, payload: { cycleId: CYCLE } });
  return { store, calls, sign, state };
}

describe("POST /contracts/sign behind the signing gate", () => {
  it.each([
    [404, "budget.cycle_not_found", undefined],
    [409, "budget.plan_invalid", { problems: [{ code: "total_zero" }] }],
    [409, "budget.account_unconfirmed", { accountIds: ["a1"] }],
    [503, "budget.terms_unavailable", undefined],
  ])("answers %i %s and stores no contract", async (status, code, details) => {
    const s = await setup({ status, code, ...(details ? { details } : {}) });
    const res = await s.sign();
    expect(res.statusCode).toBe(status);
    expect(res.json()).toEqual({
      ok: false,
      error: { code, ...(details ? { details } : {}) },
    });
    expect(s.store.allSigned("u1")).toEqual([]);
  });

  it("tells budget the contract once it is stored, also on a repeat", async () => {
    const s = await setup();
    const first = (await s.sign()).json().data.contract.id;
    await s.sign();
    expect(s.calls).toEqual([
      ["begin", "u1", CYCLE],
      ["end", "u1", CYCLE, first],
      ["end", "u1", CYCLE, first],
    ]);
  });

  it("releases the lock when nothing was stored", async () => {
    const s = await setup(undefined, true);
    expect((await s.sign()).statusCode).toBe(500);
    expect(s.calls.at(-1)).toEqual(["end", "u1", CYCLE, null]);
    expect(s.store.allSigned("u1")).toEqual([]);
  });

  it("does not ask about a cycle that budget already opened", async () => {
    const s = await setup({ status: 404, code: "budget.cycle_not_found" });
    await app!.inject({
      method: "POST",
      url: "/events/cycle-opened",
      headers,
      payload: {
        id: "11111111-1111-4111-8111-111111111111",
        type: "cycle.opened",
        occurredAt: NOW.toISOString(),
        userId: "u1",
        schemaVersion: 1,
        payload: { cycleId: CYCLE, sequence: 1, firstDay: "2026-03-02" },
      },
    });
    expect((await s.sign()).statusCode).toBe(200);
    expect(s.calls.map((c) => c[0])).toEqual(["end"]);
  });
});

describe("the budget signing gate", () => {
  const gateOf = (status: number, body: unknown, seen: unknown[] = []) =>
    createSigningGate({
      budgetUrl: () => "http://budget",
      fetchFn: async (url, init) => {
        seen.push([url, init?.body]);
        return new Response(JSON.stringify(body), { status });
      },
    });

  it("passes a refusal of budget on", async () => {
    const error = { code: "budget.account_unconfirmed", details: { accountIds: ["a"] } };
    expect(await gateOf(409, { ok: false, error }).begin("u1", CYCLE)).toEqual({
      status: 409,
      ...error,
    });
  });

  it("allows what budget allows and throws when budget cannot say", async () => {
    expect(await gateOf(200, { ok: true, data: {} }).begin("u1", CYCLE)).toBeUndefined();
    await expect(gateOf(500, {}).begin("u1", CYCLE)).rejects.toThrow();
    await expect(gateOf(500, {}).end("u1", CYCLE, undefined)).rejects.toThrow();
  });
});
