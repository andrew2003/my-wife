import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import { createApp } from "../src/app";
import { InMemoryContractStore, stubContractSummary } from "../src/contract";
import { InMemoryCycleContractStore } from "../src/cycle-contract";

const USER = "11111111-1111-4111-8111-111111111111";
const OTHER = "11111111-1111-4111-8111-111111111112";
const CYCLE1 = "22222222-2222-4222-8222-222222222221";
const CYCLE2 = "22222222-2222-4222-8222-222222222222";
/** Mondays; with four cycle weeks the first cycle's last local day is 13/12. */
const FIRST1 = "2026-11-16";
const FIRST2 = "2026-12-14";
const HANOI = "Asia/Ho_Chi_Minh";
const NEW_YORK = "America/New_York";

type Step = { open: string; firstDay: string } | { sign: string; at: string } | { legacy: string };

const open1: Step = { open: CYCLE1, firstDay: FIRST1 };
const sign1: Step = { sign: CYCLE1, at: "2026-11-16T01:00:00.000Z" };
const open2: Step = { open: CYCLE2, firstDay: FIRST2 };
const sign2: Step = { sign: CYCLE2, at: "2026-12-10T01:00:00.000Z" };

const rows: { name: string; steps: Step[]; at: string; zone?: string; locked: boolean }[] = [
  { name: "no cycle, nothing signed", steps: [], at: "2026-11-20T00:00:00Z", locked: false },
  { name: "open unsigned cycle", steps: [open1], at: "2026-11-20T00:00:00Z", locked: false },
  {
    name: "legacy placeholder contract",
    steps: [open1, { legacy: CYCLE1 }],
    at: "2026-11-20T00:00:00Z",
    locked: false,
  },
  { name: "open signed cycle", steps: [open1, sign1], at: "2026-11-20T00:00:00Z", locked: true },
  {
    name: "first contract signed before the cycle opens",
    steps: [sign1],
    at: "2026-11-16T02:00:00Z",
    locked: true,
  },
  {
    name: "after the last local day, before the last week has closed",
    steps: [open1, sign1],
    at: "2026-12-13T23:59:59Z",
    locked: true,
  },
  {
    name: "once the last week has closed",
    steps: [open1, sign1],
    at: "2026-12-14T00:00:00Z",
    locked: false,
  },
  {
    name: "west of UTC, before local midnight of the end",
    steps: [open1, sign1],
    zone: NEW_YORK,
    at: "2026-12-14T04:59:59Z",
    locked: true,
  },
  {
    name: "west of UTC, from local midnight of the end",
    steps: [open1, sign1],
    zone: NEW_YORK,
    at: "2026-12-14T05:00:00Z",
    locked: false,
  },
  {
    name: "cycle over, next contract signed and waiting to open",
    steps: [open1, sign1, sign2],
    at: "2026-12-15T00:00:00Z",
    locked: true,
  },
  {
    name: "next signed cycle opened",
    steps: [open1, sign1, sign2, open2],
    at: "2026-12-20T00:00:00Z",
    locked: true,
  },
  {
    name: "next cycle opened without a signature",
    steps: [open1, sign1, open2],
    at: "2026-12-20T00:00:00Z",
    locked: false,
  },
];

async function run(steps: Step[], at: string, zone: string) {
  let clock = new Date("2026-11-16T00:00:00.000Z");
  const contractStore = new InMemoryContractStore();
  const app = await createApp(loadConfig({ SESSION_SECRET: "s".repeat(32), LOG_LEVEL: "silent" }), {
    now: () => clock,
    contractStore,
    cycleContractStore: new InMemoryCycleContractStore(),
    readCycleSettings: async () => ({ cycleWeeks: 4, timeZone: zone }),
    readContractSettings: async () => ({
      thresholds: [{ points: 6, amountVnd: 20_000 }],
      weeklyCapVnd: 40_000,
      unlock: { date: "2027-03-31" },
    }),
  });
  for (const step of steps) {
    if ("legacy" in step) {
      contractStore.save(USER, {
        id: "33333333-3333-4333-8333-333333333333",
        cycleId: step.legacy,
        version: 1,
        signedAt: "2026-11-16T01:00:00.000Z",
        summary: stubContractSummary(),
      });
      continue;
    }
    let url = "/contracts/sign";
    let payload: object;
    if ("open" in step) {
      url = "/events/cycle-opened";
      payload = {
        id: `evt-${step.open}`,
        type: "cycle.opened",
        userId: USER,
        occurredAt: clock.toISOString(),
        schemaVersion: 1,
        payload: { cycleId: step.open, sequence: 1, firstDay: step.firstDay },
      } as unknown as EventEnvelope;
    } else {
      clock = new Date(step.at);
      payload = { cycleId: step.sign };
    }
    const res = await app.inject({ method: "POST", url, headers: { "x-user-id": USER }, payload });
    expect(res.statusCode).toBe(200);
  }
  clock = new Date(at);
  return app;
}

const read = (app: Awaited<ReturnType<typeof run>>, headers: Record<string, string>) =>
  app.inject({ method: "GET", url: "/internal/signed-cycle-lock", headers });

describe("lock of the signed reward and penalty settings", () => {
  it.each(rows)("$name", async ({ steps, at, zone, locked }) => {
    const app = await run(steps, at, zone ?? HANOI);
    const res = await read(app, { "x-user-id": USER });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, data: { locked } });
    await app.close();
  });

  it("is per user and needs a user id", async () => {
    const app = await run([open1, sign1], "2026-11-20T00:00:00Z", HANOI);
    expect((await read(app, { "x-user-id": OTHER })).json().data).toEqual({ locked: false });
    expect((await read(app, {})).statusCode).toBe(401);
    await app.close();
  });
});
