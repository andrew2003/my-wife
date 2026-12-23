import { describe, expect, it } from "vitest";
import type { EventEnvelope, EventPayload } from "@my-wife/contracts";
import { InMemoryFaultStore, type FaultLedgerEntry } from "../src/fault";
import { createUserSettingsReaders } from "../src/user-settings";
import {
  DEFAULT_REWARD_SETTINGS,
  InMemoryRewardStore,
  clearPoints,
  createRewardService,
  rebalancePoints,
  type RewardSettings,
  type RewardWeekRecord,
} from "../src/reward";

const USER = "11111111-1111-4111-8111-111111111111";
const NOW = new Date("2027-01-04T00:05:00.000Z");
const WEEKS = ["2026-12-07", "2026-12-14", "2026-12-21"] as const;

const weekClosed = (firstDay: string): EventEnvelope =>
  ({
    id: `evt-${firstDay}`,
    type: "week.closed",
    userId: USER,
    occurredAt: NOW.toISOString(),
    schemaVersion: 1,
    payload: {
      weekId: `w-${firstDay}`,
      firstDay,
      weekIndexInCycle: 1,
    } satisfies EventPayload<"week.closed">,
  }) as EventEnvelope;

const fault = (day: string, points = 2, extra: Partial<FaultLedgerEntry> = {}): FaultLedgerEntry =>
  ({
    id: `f-${day}-${points}`,
    type: "no_face",
    occurredAt: `${day}T10:00:00.000Z`,
    signalRef: `sig-${day}-${points}`,
    reasonRef: null,
    weightSnapshot: 2,
    points,
    status: "final",
    outcome: "kept",
    faultDeadline: "2027-01-04T00:00:00.000Z",
    waiver: null,
    systemCause: null,
    honestReason: false,
    ...extra,
  }) as FaultLedgerEntry;

function setup(faults: FaultLedgerEntry[], settings: Partial<RewardSettings> = {}) {
  const faultStore = new InMemoryFaultStore();
  for (const f of faults) faultStore.insertOnce(USER, f, { id: `a-${f.id}` } as never);
  const store = new InMemoryRewardStore();
  const current = { ...DEFAULT_REWARD_SETTINGS, cleanStreakDays: 70, ...settings };
  const service = createRewardService({ faultStore, store, readSettings: async () => current });
  const close = async (...days: string[]) => {
    for (const d of days) await service.onWeekClosed(weekClosed(d), NOW);
  };
  const latest = (day: string) => store.find(USER, `w-${day}`)?.pointLedger?.at(-1);
  return { faultStore, store, service, current, close, latest };
}

describe("clearPoints", () => {
  it.each([
    ["clean week clears", { prior: 5, week: 0, clean: true, on: true }, 5, 0],
    ["setting off keeps them", { prior: 5, week: 0, clean: true, on: false }, 0, 5],
    ["dirty week adds", { prior: 5, week: 3, clean: false, on: true }, 0, 8],
    ["neutral week keeps them", { prior: 5, week: 0, clean: false, on: true }, 0, 5],
    ["nothing to clear", { prior: 0, week: 0, clean: true, on: true }, 0, 0],
  ])("%s", (_name, c, cleared, after) => {
    expect(
      clearPoints({
        priorPoints: c.prior,
        weekPoints: c.week,
        clean: c.clean,
        clearsOnCleanWeek: c.on,
      }),
    ).toEqual({ cleared, after });
  });
});

describe("accumulated points at week close", () => {
  const dirty = [fault("2026-12-08", 2), fault("2026-12-15", 3)];

  it("uses the registry default: a clean week clears", () => {
    expect(DEFAULT_REWARD_SETTINGS.cleanWeekClearsPoints).toBe(true);
  });

  it.each([
    [true, { before: 5, cleared: 5, after: 0 }],
    [false, { before: 5, cleared: 0, after: 5 }],
  ])("setting %s: a clean week records %o", async (on, expected) => {
    const t = setup(dirty, { cleanWeekClearsPoints: on });
    await t.close(...WEEKS);
    expect(t.latest(WEEKS[1])).toMatchObject({ before: 2, cleared: 0, after: 5 });
    expect(t.latest(WEEKS[2])).toMatchObject({
      ...expected,
      at: NOW.toISOString(),
      sourceEventId: `evt-${WEEKS[2]}`,
    });
    expect(t.store.find(USER, `w-${WEEKS[2]}`)?.settingsSnapshot.cleanWeekClearsPoints).toBe(on);
  });

  it("does not count cancelled or waived faults", async () => {
    const t = setup([
      fault("2026-12-08", 2, { outcome: "accepted" }),
      fault("2026-12-09", 4, { outcome: "waived_system" }),
      fault("2026-12-10", 1, { outcome: "partly_accepted" }),
    ]);
    await t.close(WEEKS[0]);
    expect(t.latest(WEEKS[0])).toMatchObject({ after: 1 });
  });

  it("clears nothing while a fault of the week is not final", async () => {
    const open = fault("2026-12-22", 2, { status: "recorded", outcome: null });
    const t = setup([...dirty, open]);
    await t.close(...WEEKS);
    expect(t.store.find(USER, `w-${WEEKS[2]}`)).toBeUndefined();
    expect(t.latest(WEEKS[1])).toMatchObject({ after: 5 });
  });

  it("is idempotent under redelivery", async () => {
    const t = setup(dirty);
    await t.close(...WEEKS);
    const before = structuredClone(t.store.list(USER));
    await t.close(...WEEKS, ...WEEKS);
    expect(t.store.list(USER)).toEqual(before);
  });

  it("keeps the setting each week was judged with", async () => {
    const t = setup(dirty, { cleanWeekClearsPoints: false });
    await t.close(...WEEKS);
    t.current.cleanWeekClearsPoints = true;
    await t.close("2026-12-28");
    expect(t.latest(WEEKS[2])).toMatchObject({ after: 5 });
    expect(t.latest("2026-12-28")).toMatchObject({ before: 5, cleared: 5, after: 0 });
  });

  it("follows week order when an earlier week is judged late, keeping the trail", async () => {
    const t = setup([fault("2026-12-08", 2)]);
    await t.close(WEEKS[1]);
    await t.close(WEEKS[0]);
    expect(t.latest(WEEKS[1])).toMatchObject({ before: 2, cleared: 2, after: 0 });
    expect(t.store.find(USER, `w-${WEEKS[1]}`)?.pointLedger).toHaveLength(2);
  });

  it("restores the points when the clearing week is re-judged as neutral, once", async () => {
    const t = setup(dirty);
    await t.close(...WEEKS);
    const sick = { id: "p-1", from: "2026-12-22T00:00:00.000Z", to: "2026-12-23T00:00:00.000Z" };
    await t.service.onSpecialPeriod(USER, sick, "evt-sick", NOW);
    await t.service.onSpecialPeriod(USER, sick, "evt-sick", NOW);
    const ledger = t.store.find(USER, `w-${WEEKS[2]}`)?.pointLedger;
    expect(ledger).toHaveLength(2);
    expect(ledger?.[0]).toMatchObject({ cleared: 5, after: 0 });
    expect(ledger?.[1]).toMatchObject({
      before: 5,
      cleared: 0,
      after: 5,
      sourceEventId: "evt-sick",
    });
  });

  it.each([
    ["the old week alone", [] as string[], 2],
    ["a clean week judged late in between", [WEEKS[1]], 0],
  ])("keeps a week judged before the balance current: %s", async (_name, later, expected) => {
    const t = setup([fault("2026-12-08", 2)]);
    t.store.insertOnce(USER, {
      weekId: `w-${WEEKS[2]}`,
      firstDay: WEEKS[2],
      clean: false,
      unlocked: false,
      cleanWeeks: 0,
      settingsSnapshot: DEFAULT_REWARD_SETTINGS,
      faultIdsConsidered: [],
      event: null,
      published: false,
    });
    await t.close(WEEKS[0], ...later);
    expect(t.latest(WEEKS[2])).toMatchObject({ before: expected, after: expected });
  });

  it("starts the balance at zero for weeks judged before it was kept", () => {
    const old = {
      weekId: "w-old",
      firstDay: WEEKS[0],
      clean: true,
      unlocked: false,
      cleanWeeks: 1,
      settingsSnapshot: DEFAULT_REWARD_SETTINGS,
      faultIdsConsidered: [],
      event: null,
      published: false,
    } satisfies RewardWeekRecord;
    expect(rebalancePoints({ records: [old], at: NOW, sourceEventId: "e" })).toEqual([]);
  });
});

describe("fault.clean_week_clears_points", () => {
  it.each([
    [{ "fault.clean_week_clears_points": false }, false],
    [{}, true],
  ])("is read from the user's settings %o", async (values, expected) => {
    const readers = createUserSettingsReaders({
      identityUrl: () => "http://identity",
      fetchFn: async () => new Response(JSON.stringify({ ok: true, data: { values } })),
    });
    const settings = await readers.readRewardSettings!(USER, NOW);
    expect(settings.cleanWeekClearsPoints).toBe(expected);
  });
});
