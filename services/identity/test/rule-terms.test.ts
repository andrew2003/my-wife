import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import {
  RuleTermsResponseSchema,
  SETTINGS,
  type EventEnvelope,
  type SettingKey,
} from "@my-wife/contracts";
import { createApp, createMemoryStore } from "../src/index";
import type { RuleContext, SignedCycleTerms } from "../src/rule-terms";

const USER = { "x-user-id": "u1" };
const A1 = "0190a0a0-0000-7000-8000-0000000000a1";
const A2 = "0190a0a0-0000-7000-8000-0000000000a2";
const B1 = "0190a0a0-0000-7000-8000-0000000000b1";
const B2 = "0190a0a0-0000-7000-8000-0000000000b2";
const CURRENT = "0190a0a0-0000-7000-8000-00000000c001";
const NEXT = "0190a0a0-0000-7000-8000-00000000c002";

const cycleRef = (cycleId: string, sequence: number, ids: [string, string]) => ({
  cycleId,
  sequence,
  wants: [
    { id: ids[0], originId: A1 },
    { id: ids[1], originId: A2 },
  ],
});

/** Signed values that differ from every setting, so a read of the wrong source shows. */
const SIGNED: SignedCycleTerms = {
  thresholds: [{ points: 3, amountVnd: 50_000 }],
  weeklyCapVnd: 200_000,
  penaltySavingsUnlock: { kind: "goal", value: "5000000" },
  terms: {
    wantDeductionOrder: [A2, A1],
    withdrawalExtraPercent: 10,
    cleanStreakDays: 14,
    unlockAmountVnd: 200_000,
  },
};

const SIGNED_VIEW = {
  tiers: [{ points: 3, amountVnd: 50_000 }],
  weeklyCapVnd: 200_000,
  withdrawalExtraPercent: 10,
  cleanStreakDays: 14,
  rewardAmountVnd: 200_000,
  deductionOrder: [A2, A1],
  unlock: { kind: "goal", amountVnd: 5_000_000 },
};

async function setup(
  opts: {
    signed?: Record<string, SignedCycleTerms>;
    draft?: boolean;
    contextError?: boolean;
    unlockDate?: boolean;
    locked?: boolean;
    signedRead?: (
      cycleId: string,
      signed: Record<string, SignedCycleTerms>,
    ) => Promise<SignedCycleTerms | null>;
  } = {},
) {
  const store = createMemoryStore();
  const events: EventEnvelope[] = [];
  const signed: Record<string, SignedCycleTerms> = opts.signed ?? { [CURRENT]: SIGNED };
  const context: RuleContext = {
    current: cycleRef(CURRENT, 4, [A1, A2]),
    next: opts.draft === false ? null : cycleRef(NEXT, 5, [B1, B2]),
    categoryOrigins: { [A1]: A1, [A2]: A2, [B1]: A1, [B2]: A2 },
    ...(opts.unlockDate === false
      ? {}
      : { penaltySavingsUnlock: { kind: "maturity_date" as const, value: "2027-03-31" } }),
  };
  const app = await createApp(loadConfig({ SESSION_SECRET: "s".repeat(32), LOG_LEVEL: "silent" }), {
    store,
    publish: (e) => void events.push(e),
    signedCycleLock: async () => opts.locked ?? true,
    ruleContext: async () => {
      if (opts.contextError) throw new Error("budget down");
      return context;
    },
    signedTerms: async (_userId, cycleId) =>
      opts.signedRead ? opts.signedRead(cycleId, signed) : (signed[cycleId] ?? null),
  });
  const read = async (cycle: string) => {
    const res = await app.inject({
      method: "GET",
      url: `/settings/rule-terms?cycle=${cycle}`,
      headers: USER,
    });
    const body = RuleTermsResponseSchema.parse(res.json());
    return { status: res.statusCode, body };
  };
  const terms = async (cycle: string) => {
    const { body } = await read(cycle);
    if (!body.ok) throw new Error(body.error.code);
    return body.data;
  };
  const write = (term: string, value: unknown) =>
    app.inject({
      method: "PUT",
      url: "/settings/rule-terms",
      headers: USER,
      payload: { term, value },
    });
  const putSetting = (key: SettingKey, value: unknown) =>
    app.inject({ method: "PUT", url: "/settings", headers: USER, payload: { key, value } });
  const signingValues = async (cycleId: string) =>
    (
      await app.inject({
        method: "GET",
        url: `/internal/rule-terms/settings?cycleId=${cycleId}`,
        headers: USER,
      })
    ).json().data.values as Record<string, unknown>;
  const apply = (cycleId: string) =>
    app.inject({
      method: "POST",
      url: "/internal/rule-terms/apply",
      headers: USER,
      payload: { cycleId },
    });
  return {
    app,
    store,
    events,
    signed,
    context,
    read,
    terms,
    write,
    putSetting,
    signingValues,
    apply,
  };
}

/** Each term: request value, setting key, and the value the signature of the draft stores. */
const WRITES: [string, unknown, SettingKey, unknown][] = [
  [
    "tiers",
    [{ points: 4, amountVnd: 60_000 }],
    "fault.thresholds",
    [{ points: 4, amountVnd: 60_000 }],
  ],
  ["weeklyCapVnd", 300_000, "penalty.weekly_cap_vnd", 300_000],
  ["withdrawalExtraPercent", 30, "penalty.withdrawal_extra_percent", 30],
  ["cleanStreakDays", 21, "reward.clean_streak_days", 21],
  ["rewardAmountVnd", 300_000, "reward.unlock_amount_vnd", 300_000],
  ["deductionOrder", [B2, B1], "penalty.want_deduction_order", [B2, B1]],
  [
    "unlock",
    { kind: "maturity_date", date: "2027-06-30" },
    "contract.penalty_savings_unlock",
    { date: "2027-06-30" },
  ],
  [
    "unlock",
    { kind: "goal", amountVnd: 7_000_000 },
    "contract.penalty_savings_unlock",
    { goalAmountVnd: 7_000_000 },
  ],
];

describe("GET /settings/rule-terms", () => {
  it("returns the signed values of the running signed cycle, not the settings", async () => {
    const { terms, store } = await setup();
    await store.saveSetting("u1", "reward.unlock_amount_vnd", 999_000, {
      id: "x",
      userId: "u1",
      actorId: "u1",
      key: "reward.unlock_amount_vnd",
      before: 50_000,
      after: 999_000,
      at: "2026-12-19T00:00:00.000Z",
    });
    expect(await terms("current")).toEqual({
      cycle: "current",
      cycleId: CURRENT,
      signed: true,
      terms: SIGNED_VIEW,
    });
  });

  it("defaults to the current cycle and rejects another selector", async () => {
    const { app } = await setup();
    const res = await app.inject({ method: "GET", url: "/settings/rule-terms", headers: USER });
    expect(res.json().data.cycle).toBe("current");
    const bad = await app.inject({
      method: "GET",
      url: "/settings/rule-terms?cycle=last",
      headers: USER,
    });
    expect(bad.statusCode).toBe(400);
  });

  it("returns pending values for an unsigned draft, in the draft's category ids", async () => {
    const { terms, store } = await setup();
    await store.saveSetting("u1", "penalty.want_deduction_order", [A2, A1], {
      id: "x",
      userId: "u1",
      actorId: "u1",
      key: "penalty.want_deduction_order",
      before: [],
      after: [A2, A1],
      at: "2026-12-19T00:00:00.000Z",
    });
    const next = await terms("next");
    expect(next).toMatchObject({ cycleId: NEXT, signed: false });
    expect(next.terms.deductionOrder).toEqual([B2, B1]);
  });

  it.each([
    ["no stored order", [], [B1, B2]],
    ["a partial order, listed categories only", [A2], [B2]],
  ])("lists the draft want categories for %s", async (_name, stored, expected) => {
    const { terms, store } = await setup();
    await store.saveSetting("u1", "penalty.want_deduction_order", stored, {
      id: "x",
      userId: "u1",
      actorId: "u1",
      key: "penalty.want_deduction_order",
      before: [],
      after: stored,
      at: "2026-12-19T00:00:00.000Z",
    });
    expect((await terms("next")).terms.deductionOrder).toEqual(expected);
  });

  it("resolves the default unlock condition to budget's date", async () => {
    const { terms } = await setup();
    expect((await terms("next")).terms.unlock).toEqual({
      kind: "maturity_date",
      date: "2027-03-31",
    });
  });

  it("returns no unlock condition, never the literal, when budget holds no date", async () => {
    const { terms } = await setup({ unlockDate: false });
    expect((await terms("next")).terms.unlock).toBeNull();
  });

  it("answers no_next_draft without a draft", async () => {
    const { read } = await setup({ draft: false });
    const res = await read("next");
    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ error: { code: "identity.no_next_draft" } });
  });

  it("answers 503 when budget cannot be read", async () => {
    const { read } = await setup({ contextError: true });
    const res = await read("current");
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ error: { code: "identity.terms_unavailable" } });
  });
});

describe("PUT /settings/rule-terms", () => {
  it.each(WRITES)(
    "stores %s for the draft and leaves the running cycle and settings unchanged",
    async (term, value, key, signedAs) => {
      const s = await setup();
      const res = await s.write(term, value);
      expect(res.statusCode).toBe(200);
      const body = RuleTermsResponseSchema.parse(res.json());
      expect(body.ok && body.data.terms[term as "tiers"]).toEqual(value);
      expect((await s.terms("next")).terms[term as "tiers"]).toEqual(value);
      expect((await s.terms("current")).terms).toEqual(SIGNED_VIEW);
      expect((await s.store.getSettingOverrides("u1"))[key]).toBeUndefined();
      expect((await s.signingValues(NEXT))[key]).toEqual(signedAs);
      expect((await s.signingValues(CURRENT))[key]).toEqual(SETTINGS[key].default);
      expect(await s.store.listSettingAudit("u1")).toHaveLength(1);
    },
  );

  it("keeps the order by category when the draft is replaced by new ids", async () => {
    const s = await setup();
    await s.write("deductionOrder", [B2, B1]);
    s.context.next = cycleRef(NEXT, 5, [A1, A2]);
    expect((await s.terms("next")).terms.deductionOrder).toEqual([A2, A1]);
  });

  it.each([
    ["deductionOrder", [A1]],
    ["deductionOrder", [B1, B1]],
    ["cleanStreakDays", 0],
    ["rewardAmountVnd", 1.5],
    ["withdrawalExtraPercent", 101],
    ["unlock", "end_of_first_cycle_after_trial"],
    ["nothing", 1],
  ])("rejects %s = %j and stores nothing", async (term, value) => {
    const s = await setup();
    const res = await s.write(term, value);
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("identity.invalid_setting");
    expect(await s.store.listSettingAudit("u1")).toEqual([]);
  });

  it("refuses to change a signed draft", async () => {
    const s = await setup({ signed: { [CURRENT]: SIGNED, [NEXT]: SIGNED } });
    const res = await s.write("cleanStreakDays", 21);
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe("identity.signed_cycle_locked");
  });

  it("answers no_next_draft without a draft", async () => {
    const s = await setup({ draft: false });
    const res = await s.write("cleanStreakDays", 21);
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe("identity.no_next_draft");
  });

  it("refuses a write that waited while the draft was signed", async () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    let draftChecks = 0;
    const s = await setup({
      signedRead: async (cycleId, signed) => {
        // The first write holds the queue while the second one arrives.
        if (cycleId === NEXT && ++draftChecks === 1) await held;
        return signed[cycleId] ?? null;
      },
    });
    const first = s.write("cleanStreakDays", 21);
    const second = s.write("rewardAmountVnd", 300_000);
    await new Promise((resolve) => setTimeout(resolve, 20));
    s.signed[NEXT] = SIGNED;
    release();
    await first;
    expect((await second).statusCode).toBe(409);
  });

  it("signs only the listed categories of a partial order", async () => {
    const s = await setup();
    expect((await s.write("deductionOrder", [B2])).statusCode).toBe(200);
    expect((await s.signingValues(NEXT))["penalty.want_deduction_order"]).toEqual([B2]);
  });

  it("keeps both of two writes made at once", async () => {
    const s = await setup();
    await Promise.all([s.write("cleanStreakDays", 21), s.write("rewardAmountVnd", 300_000)]);
    expect((await s.terms("next")).terms).toMatchObject({
      cleanStreakDays: 21,
      rewardAmountVnd: 300_000,
    });
  });

  it("lets a later PUT /settings of the same key replace the pending value", async () => {
    const s = await setup();
    await s.write("weeklyCapVnd", 300_000);
    expect((await s.putSetting("penalty.weekly_cap_vnd", 400_000)).statusCode).toBe(200);
    expect((await s.terms("next")).terms.weeklyCapVnd).toBe(400_000);
  });
});

describe("pending terms of the next cycle", () => {
  it("become settings once the signed draft is the current cycle, with audit records", async () => {
    const s = await setup();
    await s.write("cleanStreakDays", 21);
    await s.write("deductionOrder", [B2, B1]);

    // Not current yet: nothing moves.
    s.signed[NEXT] = {
      ...SIGNED,
      terms: { ...SIGNED.terms!, cleanStreakDays: 21, wantDeductionOrder: [B2, B1] },
    };
    await s.apply(NEXT);
    expect((await s.store.getSettingOverrides("u1"))["reward.clean_streak_days"]).toBeUndefined();

    s.context.current = s.context.next;
    s.context.next = null;
    expect((await s.apply(NEXT)).statusCode).toBe(200);
    const stored = await s.store.getSettingOverrides("u1");
    expect(stored["reward.clean_streak_days"]).toBe(21);
    expect(stored["penalty.want_deduction_order"]).toEqual([B2, B1]);
    const audits = await s.store.listSettingAudit("u1");
    expect(audits.filter((a) => a.key === "reward.clean_streak_days")).toHaveLength(1);
    const count = audits.length;
    await s.apply(NEXT);
    expect(await s.store.listSettingAudit("u1")).toHaveLength(count);
  });

  it("stay pending while the current cycle is unsigned", async () => {
    const s = await setup({ signed: {} });
    await s.write("cleanStreakDays", 21);
    s.context.current = s.context.next;
    s.context.next = null;
    await s.apply(NEXT);
    expect((await s.store.getSettingOverrides("u1"))["reward.clean_streak_days"]).toBeUndefined();
    expect((await s.terms("current")).terms.cleanStreakDays).toBe(21);
  });

  it("are not signed into an earlier cycle", async () => {
    const s = await setup({ signed: {} });
    await s.write("cleanStreakDays", 21);
    expect((await s.signingValues(CURRENT))["reward.clean_streak_days"]).toBe(7);
  });

  it("signs the live order in the ids of the cycle being signed", async () => {
    const s = await setup();
    await s.store.saveSetting("u1", "penalty.want_deduction_order", [A2, A1], {
      id: "x",
      userId: "u1",
      actorId: "u1",
      key: "penalty.want_deduction_order",
      before: [],
      after: [A2, A1],
      at: "2026-12-19T00:00:00.000Z",
    });
    expect((await s.signingValues(NEXT))["penalty.want_deduction_order"]).toEqual([B2, B1]);
    expect((await s.signingValues("unknown"))["penalty.want_deduction_order"]).toEqual([A2, A1]);
  });
});

const A3 = "0190a0a0-0000-7000-8000-0000000000a3";
const B3 = "0190a0a0-0000-7000-8000-0000000000b3";
const C1 = "0190a0a0-0000-7000-8000-0000000000c1";
const C2 = "0190a0a0-0000-7000-8000-0000000000c2";
const C3 = "0190a0a0-0000-7000-8000-0000000000c3";
const AFTER = "0190a0a0-0000-7000-8000-00000000c003";

const wantsOf = (pairs: [string, string][]) => pairs.map(([id, originId]) => ({ id, originId }));

/** The draft keeps A1 and A2 (as B1, B2) and may add A3, new in the draft, as B3. */
const DRAFTS = {
  unchanged: wantsOf([
    [B1, A1],
    [B2, A2],
  ]),
  added: wantsOf([
    [B1, A1],
    [B2, A2],
    [B3, A3],
  ]),
  removed: wantsOf([[B2, A2]]),
  replaced: wantsOf([
    [B2, A2],
    [B3, A3],
  ]),
};

async function withDraft(draft: keyof typeof DRAFTS) {
  const s = await setup();
  s.context.next = { cycleId: NEXT, sequence: 5, wants: DRAFTS[draft] };
  s.context.categoryOrigins[B3] = A3;
  return s;
}

const chooseOrder = (s: Awaited<ReturnType<typeof setup>>, order: string[]) =>
  s.store.saveSetting("u1", "penalty.want_deduction_order", order, {
    id: "x",
    userId: "u1",
    actorId: "u1",
    key: "penalty.want_deduction_order",
    before: [],
    after: order,
    at: "2026-12-19T00:00:00.000Z",
  });

describe("deduction order of the next draft", () => {
  /** Name, draft, order in the settings, order written for the draft, shown, signed. */
  const CASES: [string, keyof typeof DRAFTS, string[], string[] | null, string[], string[]][] = [
    ["appends an added category", "added", [A2, A1], null, [B2, B1, B3], [B2, B1, B3]],
    ["drops a removed category", "removed", [A2, A1], null, [B2], [B2]],
    ["drops and appends at once", "replaced", [A2, A1], null, [B2, B3], [B2, B3]],
    ["keeps an unchanged chosen order", "unchanged", [A2, A1], null, [B2, B1], [B2, B1]],
    ["keeps a category left out on purpose", "added", [A2], null, [B2, B3], [B2, B3]],
    ["appends when every listed one is gone", "replaced", [A1], null, [B3], [B3]],
    [
      "appends to an order written for the draft",
      "added",
      [],
      [B2, B1],
      [B2, B1, B3],
      [B2, B1, B3],
    ],
    ["signs the want list when none is chosen", "added", [], null, [B1, B2, B3], []],
  ];

  it.each(CASES)("%s", async (_name, draft, live, written, shown, signed) => {
    const s = await withDraft(draft);
    await chooseOrder(s, live);
    if (written) {
      // Written before the category was added.
      s.context.next!.wants = DRAFTS.unchanged;
      expect((await s.write("deductionOrder", written)).statusCode).toBe(200);
      s.context.next!.wants = DRAFTS[draft];
    }
    expect((await s.terms("next")).terms.deductionOrder).toEqual(shown);
    expect((await s.signingValues(NEXT))["penalty.want_deduction_order"]).toEqual(signed);
  });

  it("does not append to the order of the current cycle", async () => {
    const s = await withDraft("added");
    await chooseOrder(s, [A2]);
    expect((await s.signingValues(CURRENT))["penalty.want_deduction_order"]).toEqual([A2]);
  });
});

describe("the signed complete order once its cycle is current", () => {
  async function openSigned(live: string[], signedOrder: string[]) {
    const s = await withDraft("added");
    await chooseOrder(s, live);
    s.signed[NEXT] = { ...SIGNED, terms: { ...SIGNED.terms!, wantDeductionOrder: signedOrder } };
    s.context.current = s.context.next;
    s.context.next = null;
    await s.apply(NEXT);
    return s;
  }
  const orderOf = async (s: Awaited<ReturnType<typeof setup>>) =>
    (await s.store.getSettingOverrides("u1"))["penalty.want_deduction_order"];

  it("becomes the setting, with one audit record, and the following draft keeps it", async () => {
    const s = await openSigned([A2, A1], [B2, B1, B3]);
    expect(await orderOf(s)).toEqual([B2, B1, B3]);
    expect(await s.store.listSettingAudit("u1")).toHaveLength(2);
    expect(s.events.map((e) => e.type)).toEqual(["user.updated"]);
    await s.apply(NEXT);
    expect(await s.store.listSettingAudit("u1")).toHaveLength(2);

    s.context.next = {
      cycleId: AFTER,
      sequence: 6,
      wants: wantsOf([
        [C1, A1],
        [C2, A2],
        [C3, A3],
      ]),
    };
    Object.assign(s.context.categoryOrigins, { [C1]: A1, [C2]: A2, [C3]: A3 });
    expect((await s.terms("next")).terms.deductionOrder).toEqual([C2, C1, C3]);
  });

  it("keeps an order written for a later draft while due and grown values are applied", async () => {
    const s = await withDraft("added");
    await chooseOrder(s, [A2, A1]);
    await s.write("cleanStreakDays", 21);
    const opened = s.context.next!;
    const later = {
      cycleId: AFTER,
      sequence: 6,
      wants: wantsOf([
        [C1, A1],
        [C2, A2],
        [C3, A3],
      ]),
    };
    Object.assign(s.context.categoryOrigins, { [C1]: A1, [C2]: A2, [C3]: A3 });
    s.context.next = later;
    expect((await s.write("deductionOrder", [C3, C1, C2])).statusCode).toBe(200);

    s.signed[NEXT] = {
      ...SIGNED,
      terms: { ...SIGNED.terms!, cleanStreakDays: 21, wantDeductionOrder: [B2, B1, B3] },
    };
    s.context.current = opened;
    await s.apply(NEXT);

    const stored = await s.store.getSettingOverrides("u1");
    expect(stored["reward.clean_streak_days"]).toBe(21);
    expect(stored["penalty.want_deduction_order"]).toEqual([B2, B1, B3]);
    expect((await s.terms("next")).terms.deductionOrder).toEqual([C3, C1, C2]);
  });

  it.each([
    ["no order was chosen", [], [B2, B1, B3]],
    ["nothing was added", [A2, A1], [B2, B1]],
    ["the chosen order differs from the signed one", [A1, A2], [B2, B1, B3]],
  ])("leaves the setting alone when %s", async (_name, live, signedOrder) => {
    const s = await openSigned(live, signedOrder);
    expect(await orderOf(s)).toEqual(live);
    expect(await s.store.listSettingAudit("u1")).toHaveLength(1);
  });
});

describe("writes while the next cycle is being signed", () => {
  it("refuses a term once rules has read the settings it signs with", async () => {
    const s = await setup();
    await s.signingValues(NEXT);
    const res = await s.write("weeklyCapVnd", 300_000);
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe("identity.signed_cycle_locked");
  });

  it("keeps the draft writable when the current cycle is read", async () => {
    const s = await setup();
    await s.signingValues(CURRENT);
    expect((await s.write("weeklyCapVnd", 300_000)).statusCode).toBe(200);
  });
});
