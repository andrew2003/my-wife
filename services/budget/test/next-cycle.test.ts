import { describe, expect, it } from "vitest";
import type { EventEnvelope } from "@my-wife/contracts";
import { createOnboardingHandler, MemorySampleBudgetStore } from "../src/onboarding";
import { createContractSignedHandler, createCycleApprover } from "../src/approval";
import { canDraftNextCycle, createNextCycleDrafter, nextCycleFirstDay } from "../src/next-cycle";

const START = new Date("2026-03-01T10:00:00Z");

async function seeded(state: "draft" | "running" | "closing" | "closed" = "running") {
  const store = new MemorySampleBudgetStore();
  let n = 0;
  const newId = () => `id-${++n}`;
  await createOnboardingHandler({
    sampleAccounts: true,
    store,
    locale: "en",
    now: () => START,
    newId,
    publish: () => undefined,
  })({
    id: "e0",
    type: "onboarding.step_completed",
    occurredAt: START.toISOString(),
    userId: "u1",
    schemaVersion: 1,
    payload: { step: "qa_templates", skipped: true },
  } as EventEnvelope);
  const record = store.get("u1")!;
  record.cycle.state = state;
  record.cycle.firstDay = "2026-03-01";
  record.cycle.weeks = 4;
  const published: EventEnvelope[] = [];
  let clock = START;
  const publish = (e: EventEnvelope) => {
    published.push(e);
  };
  const drafter = createNextCycleDrafter({ store, now: () => clock, newId, publish });
  const approver = createCycleApprover({ store, now: () => clock, publish });
  const signed = createContractSignedHandler({ store });
  return {
    store,
    record,
    published,
    drafter,
    approver,
    signed,
    setNow: (d: Date) => (clock = d),
  };
}

// Cycle of 4 weeks from 2026-03-01: week 4 is 2026-03-22 to 2026-03-28.
describe("canDraftNextCycle", () => {
  const cases: [string, "draft" | "running" | "closing" | "closed", string, boolean][] = [
    ["first week of a running cycle", "running", "2026-03-02T00:00:00Z", false],
    ["third week of a running cycle", "running", "2026-03-21T16:59:59Z", false],
    ["first instant of the last week", "running", "2026-03-21T17:00:00Z", true],
    ["last day of the last week", "running", "2026-03-28T16:59:59Z", true],
    ["a closing cycle", "closing", "2026-03-29T08:00:00Z", true],
    ["a closed cycle", "closed", "2026-04-02T08:00:00Z", true],
    ["a draft cycle", "draft", "2026-03-25T08:00:00Z", false],
  ];
  it.each(cases)("%s", async (_name, state, at, expected) => {
    const s = await seeded(state);
    expect(canDraftNextCycle(s.record, new Date(at))).toBe(expected);
  });
});

describe("nextCycleFirstDay", () => {
  it("is the day after the last day of the cycle", () => {
    expect(nextCycleFirstDay("2026-03-01", 4)).toBe("2026-03-29");
    expect(nextCycleFirstDay("2026-12-14", 2)).toBe("2026-12-28");
  });
});

describe("draft the next cycle in the last week", () => {
  it("creates a draft with the next sequence and copied plan, and announces it once", async () => {
    const s = await seeded();
    s.setNow(new Date("2026-03-23T09:00:00Z"));
    const res = await s.drafter({ userId: "u1" });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const next = s.store.get("u1")!.nextDraft!;
    expect(next.cycle).toMatchObject({
      sequence: s.record.cycle.sequence + 1,
      firstDay: "2026-03-29",
      state: "draft",
      commitmentId: null,
    });
    expect(next.cycle.id).not.toBe(s.record.cycle.id);
    expect(next.categories).toHaveLength(s.record.categories.length);
    expect(next.categories.map((c) => c.cycleLimitVnd)).toEqual(
      s.record.categories.map((c) => c.cycleLimitVnd),
    );
    expect(next.categories[0]!.id).not.toBe(s.record.categories[0]!.id);
    expect(s.record.cycle.state).toBe("running");
    const drafted = s.published.filter((e) => e.type === "cycle.draft_created");
    expect(drafted).toHaveLength(1);

    // A second call returns the same draft and does not announce again.
    const again = await s.drafter({ userId: "u1" });
    expect(again.ok && again.data.cycle.id).toBe(next.cycle.id);
    expect(s.published.filter((e) => e.type === "cycle.draft_created")).toHaveLength(1);
    expect(s.record.audit.some((a) => a.action === "next_cycle_draft_created")).toBe(true);
  });

  it("refuses before the last week and for an unknown user", async () => {
    const s = await seeded();
    s.setNow(new Date("2026-03-10T09:00:00Z"));
    const early = await s.drafter({ userId: "u1" });
    expect(early).toEqual({ ok: false, error: { code: "budget.next_cycle_too_early" } });
    expect(s.store.get("u1")!.nextDraft).toBeUndefined();
    const none = await s.drafter({ userId: "nobody" });
    expect(none).toEqual({ ok: false, error: { code: "budget.cycle_not_found" } });
  });

  it("retries the announcement after a failed publish without a second draft", async () => {
    const s = await seeded();
    s.setNow(new Date("2026-03-23T09:00:00Z"));
    let down = true;
    const drafter = createNextCycleDrafter({
      store: s.store,
      now: () => new Date("2026-03-23T09:00:00Z"),
      newId: (() => {
        let k = 0;
        return () => `n-${++k}`;
      })(),
      publish: (e) => {
        if (down) throw new Error("bus down");
        s.published.push(e);
      },
    });
    await expect(drafter({ userId: "u1" })).rejects.toThrow("bus down");
    down = false;
    const res = await drafter({ userId: "u1" });
    expect(res.ok).toBe(true);
    expect(s.published.filter((e) => e.type === "cycle.draft_created")).toHaveLength(1);
  });

  it("records the contract signed for the next draft", async () => {
    const s = await seeded();
    s.setNow(new Date("2026-03-23T09:00:00Z"));
    await s.drafter({ userId: "u1" });
    const next = s.store.get("u1")!.nextDraft!;
    await s.signed({
      id: "ev-s",
      type: "contract.signed",
      occurredAt: "2026-03-23T09:05:00Z",
      userId: "u1",
      schemaVersion: 1,
      payload: { contractId: "k2", cycleId: next.cycle.id, version: 1 },
    } as EventEnvelope);
    expect(s.store.get("u1")!.signedContracts).toContainEqual({
      contractId: "k2",
      cycleId: next.cycle.id,
    });
  });
});

describe("approving the next draft", () => {
  const states = ["running", "closing"] as const;
  it.each(states)("does not become awaiting_funds while the current cycle is %s", async (state) => {
    const s = await seeded("running");
    s.setNow(new Date("2026-03-23T09:00:00Z"));
    await s.drafter({ userId: "u1" });
    const record = s.store.get("u1")!;
    record.cycle.state = state;
    const next = record.nextDraft!;
    for (const a of record.accounts) a.emailNotificationsConfirmed = true;
    await s.signed({
      id: "ev-s",
      type: "contract.signed",
      occurredAt: "2026-03-23T09:05:00Z",
      userId: "u1",
      schemaVersion: 1,
      payload: { contractId: "k2", cycleId: next.cycle.id, version: 1 },
    } as EventEnvelope);
    const res = await s.approver({ userId: "u1", cycleId: next.cycle.id, commitmentId: "k2" });
    expect(res).toEqual({
      ok: false,
      error: { code: "budget.previous_cycle_not_closed", details: { state } },
    });
    expect(s.store.get("u1")!.nextDraft!.cycle.state).toBe("draft");
    expect(s.published.some((e) => e.type === "cycle.funds_requested")).toBe(false);
  });
});

describe("an unpublished draft announcement across promotion", () => {
  it("still publishes cycle.draft_created once after the signed draft was approved", async () => {
    const s = await seeded();
    s.setNow(new Date("2026-03-23T09:00:00Z"));
    let down = true;
    const failing = createNextCycleDrafter({
      store: s.store,
      now: () => new Date("2026-03-23T09:00:00Z"),
      newId: (() => {
        let k = 0;
        return () => `n-${++k}`;
      })(),
      publish: (e) => {
        if (down) throw new Error("bus down");
        s.published.push(e);
      },
    });
    await expect(failing({ userId: "u1" })).rejects.toThrow("bus down");
    const record = s.store.get("u1")!;
    const next = record.nextDraft!;
    record.cycle.state = "closed";
    for (const a of record.accounts) a.emailNotificationsConfirmed = true;
    await s.signed({
      id: "ev-s",
      type: "contract.signed",
      occurredAt: "2026-03-23T09:05:00Z",
      userId: "u1",
      schemaVersion: 1,
      payload: { contractId: "k2", cycleId: next.cycle.id, version: 1 },
    } as EventEnvelope);
    s.setNow(new Date("2026-03-30T09:00:00Z"));
    const approved = await s.approver({
      userId: "u1",
      cycleId: next.cycle.id,
      commitmentId: "k2",
    });
    expect(approved.ok).toBe(true);
    expect(s.store.get("u1")!.nextDraft).toBeUndefined();

    down = false;
    await failing({ userId: "u1" });
    await failing({ userId: "u1" });
    const created = s.published.filter((e) => e.type === "cycle.draft_created");
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({
      id: `draft-created-${next.cycle.id}`,
      payload: { cycleId: next.cycle.id, sequence: next.cycle.sequence },
    });
  });
});
