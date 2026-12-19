import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { RuleTermsResponseSchema, type EventEnvelope, type RuleTerms } from "@my-wife/contracts";
import { createOnboardingHandler, MemorySampleBudgetStore } from "@my-wife/budget";
import { createUserSettingsReaders } from "@my-wife/rules";
import { startAll, type Runner } from "../src/runner";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const USER = "u1";
const NOW = new Date("2026-11-16T01:00:00Z");
const headers = { "content-type": "application/json", "x-user-id": USER };
let runner: Runner | undefined;

afterEach(async () => {
  await runner?.stop();
  runner = undefined;
});

async function setup() {
  const store = new MemorySampleBudgetStore();
  await createOnboardingHandler({
    sampleAccounts: true,
    store,
    locale: "en",
    now: () => NOW,
    newId: randomUUID,
    publish: () => undefined,
  })({
    id: "e0",
    type: "onboarding.step_completed",
    occurredAt: NOW.toISOString(),
    userId: USER,
    schemaVersion: 1,
    payload: { step: "qa_templates", skipped: true },
  } as EventEnvelope);
  const record = (await store.find(USER))!;
  record.cycle.state = "running";
  // A cycle is signed only with confirmed bank mail (MW-545).
  for (const account of record.accounts) account.emailNotificationsConfirmed = true;
  const readers = createUserSettingsReaders({ identityUrl: () => runner!.urls.identity });
  runner = await startAll(config, {
    ephemeralPorts: true,
    budget: { store, now: () => NOW },
    rules: { ...readers, now: () => NOW },
    identity: { now: () => NOW },
  });
  const call = async (url: string, method = "GET", body?: unknown) => {
    const res = await fetch(url, {
      method,
      headers: body ? headers : { "x-user-id": USER },
      body: body ? JSON.stringify(body) : undefined,
    });
    const json = await res.json();
    expect(res.status, JSON.stringify(json)).toBe(200);
    return json;
  };
  const terms = async (cycle: "current" | "next") => {
    const body = RuleTermsResponseSchema.parse(
      await call(`${runner!.urls.identity}/settings/rule-terms?cycle=${cycle}`),
    );
    if (!body.ok) throw new Error(body.error.code);
    return body.data;
  };
  const write = (term: string, value: unknown) =>
    call(`${runner!.urls.identity}/settings/rule-terms`, "PUT", { term, value });
  const sign = (cycleId: string) =>
    call(`${runner!.urls.rules}/contracts/sign`, "POST", { cycleId });
  const open = (cycleId: string, sequence: number, firstDay: string) =>
    call(`${runner!.urls.rules}/events/cycle-opened`, "POST", {
      id: `open-${cycleId}`,
      type: "cycle.opened",
      occurredAt: NOW.toISOString(),
      userId: USER,
      schemaVersion: 1,
      payload: { cycleId, sequence, firstDay },
    });
  const wants = (categories: typeof record.categories) =>
    categories
      .filter((c) => c.priority === "want")
      .sort((a, b) => (a.wantOrder ?? 0) - (b.wantOrder ?? 0));
  return { store, record, call, terms, write, sign, open, wants };
}

const CHANGES: [keyof RuleTerms, unknown][] = [
  ["tiers", [{ points: 4, amountVnd: 60_000 }]],
  ["weeklyCapVnd", 300_000],
  ["withdrawalExtraPercent", 30],
  ["cleanStreakDays", 21],
  ["rewardAmountVnd", 300_000],
  ["unlock", { kind: "goal", amountVnd: 7_000_000 }],
];

describe("rule terms per cycle in the dev runner", () => {
  it("prepares and signs the next cycle without changing the signed running one", async () => {
    const s = await setup();
    const first = s.record.cycle;
    const mine = s.wants(s.record.categories);
    expect(mine.length).toBeGreaterThan(1);
    await s.open(first.id, first.sequence, first.firstDay);
    await s.sign(first.id);
    const signed = await s.terms("current");
    expect(signed).toMatchObject({ cycleId: first.id, signed: true });
    expect(signed.terms.unlock).toMatchObject({ kind: "maturity_date" });

    await s.call(`${runner!.urls.budget}/budget/cycles/next-draft`, "POST", {});
    const draft = (await s.store.find(USER))!.nextDraft!;
    const theirs = s.wants(draft.categories);
    expect((await s.terms("next")).terms.deductionOrder).toEqual(theirs.map((c) => c.id));

    const order = theirs.map((c) => c.id).reverse();
    for (const [term, value] of CHANGES) await s.write(term, value);
    await s.write("deductionOrder", order);
    const [a, b] = theirs.map((c) => ({ id: c.id, code: c.shortCode }));
    for (const [entityId, value] of [
      [a!.id, "TMP"],
      [b!.id, a!.code],
      [a!.id, b!.code],
    ]) {
      await s.call(`${runner!.urls.budget}/budget/sheet/categories?cycle=next`, "POST", {
        action: "set",
        entityId,
        field: "shortCode",
        value,
      });
    }
    expect(await s.terms("current")).toEqual(signed);
    const pending = Object.fromEntries(CHANGES);
    expect((await s.terms("next")).terms).toEqual({ ...pending, deductionOrder: order });

    await s.sign(draft.cycle.id);
    expect(await s.terms("next")).toMatchObject({
      signed: true,
      terms: { ...pending, deductionOrder: order },
    });
    expect(await s.terms("current")).toEqual(signed);

    // The current cycle closes and the signed draft opens.
    const record = (await s.store.find(USER))!;
    record.cycle.state = "closed";
    expect(await s.store.approveDraft(USER, draft.cycle.id, "c2", NOW)).toBe("ok");
    (await s.store.find(USER))!.cycle.state = "running";
    await s.open(draft.cycle.id, draft.cycle.sequence, draft.cycle.firstDay);
    const { data } = await s.call(`${runner!.urls.identity}/settings`);
    expect(data.values).toMatchObject({
      "reward.clean_streak_days": 21,
      "penalty.weekly_cap_vnd": 300_000,
      "penalty.want_deduction_order": order,
      "contract.penalty_savings_unlock": { goalAmountVnd: 7_000_000 },
    });
    expect((await s.terms("current")).terms).toEqual({ ...pending, deductionOrder: order });
  });

  it("serves the plan checks and the penalty preview from the terms of each cycle", async () => {
    const s = await setup();
    await s.call(`${runner!.urls.budget}/budget/cycles/next-draft`, "POST", {});
    await s.write("weeklyCapVnd", 0);
    const problems = async (query: string) =>
      (await s.call(`${runner!.urls.budget}/budget/plan/checks${query}`)).data.problems.map(
        (p: { code: string }) => p.code,
      );
    expect(await problems("?cycle=next")).toContain("weekly_cap_zero");
    expect(await problems("")).not.toContain("weekly_cap_zero");

    await s.write("tiers", [{ points: 4, amountVnd: 60_000 }]);
    const preview = async (cycle: string) =>
      (await s.call(`${runner!.urls.rules}/penalties/preview?points=12&cycle=${cycle}`)).data;
    expect(await preview("next")).toMatchObject({
      tierPoints: 4,
      penaltyVnd: 60_000,
      paidVnd: 0,
      carriedVnd: 60_000,
    });
    expect(await preview("current")).toMatchObject({ tierPoints: 12, paidVnd: 50_000 });
  });
});
