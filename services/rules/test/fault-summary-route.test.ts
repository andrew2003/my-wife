import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { FaultSummaryResponseSchema, ListFaultsResponseSchema } from "@my-wife/contracts";
import { createApp } from "../src/app";
import { InMemoryFaultStore, type FaultLedgerEntry } from "../src/fault";
import { InMemoryRewardStore, type RewardWeekRecord } from "../src/reward";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const USER = "11111111-1111-4111-8111-111111111111";
const OTHER = "99999999-9999-4999-8999-999999999999";
// Wednesday; the running UTC week starts on Monday 2026-12-14.
const NOW = new Date("2026-12-16T10:00:00.000Z");

type Spec = {
  status: FaultLedgerEntry["status"];
  at: string;
  points?: number;
  outcome?: FaultLedgerEntry["outcome"];
  type?: FaultLedgerEntry["type"];
  honest?: boolean;
};

function build(specs: Spec[], other: Spec[] = [], rewards?: RewardWeekRecord[]) {
  const store = new InMemoryFaultStore();
  let n = 0;
  const add = (user: string, s: Spec) => {
    n += 1;
    store.insertOnce(
      user,
      {
        id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
        type: s.type ?? "camera_off",
        occurredAt: s.at,
        signalRef: `sig-${n}`,
        reasonRef: null,
        weightSnapshot: 2,
        points: s.points ?? 2,
        status: s.status,
        outcome: s.outcome ?? (s.status === "final" ? "kept" : null),
        faultDeadline: "2026-12-30T00:00:00.000Z",
        waiver: null,
        systemCause: null,
        honestReason: s.honest ?? false,
      } as FaultLedgerEntry,
      { id: `a${n}` } as never,
    );
  };
  specs.forEach((s) => add(USER, s));
  other.forEach((s) => add(OTHER, s));
  const rewardStore = new InMemoryRewardStore();
  for (const r of rewards ?? []) rewardStore.insertOnce(USER, r);
  return createApp(config, { faultStore: store, rewardStore, now: () => NOW });
}

const get = (app: ReturnType<typeof build>, url: string, user: string | null = USER) =>
  app.inject({ method: "GET", url, headers: user ? { "x-user-id": user } : {} });

describe("GET /faults/summary", () => {
  it("requires the forwarded user id", async () => {
    expect((await get(build([]), "/faults/summary", null)).statusCode).toBe(401);
  });

  it("counts every fault per status, not one page, and parses with the shared schema", async () => {
    const specs: Spec[] = [];
    // 130 faults (more than the largest page of 100): 70 final, 30 recorded, 20 under review, 10 pending.
    const plan: [FaultLedgerEntry["status"], number][] = [
      ["final", 70],
      ["recorded", 30],
      ["under_review", 20],
      ["pending_reason", 10],
    ];
    let day = 0;
    for (const [status, count] of plan)
      for (let i = 0; i < count; i++) {
        day += 1;
        const d = String((day % 28) + 1).padStart(2, "0");
        specs.push({ status, at: `2026-10-${d}T0${i % 9}:00:00.000Z` });
      }
    const other: Spec[] = [{ status: "final", at: "2026-10-05T00:00:00.000Z" }];
    const res = await get(build(specs, other), "/faults/summary");
    expect(res.statusCode).toBe(200);
    const body = FaultSummaryResponseSchema.parse(res.json());
    if (!body.ok) throw new Error("expected ok");
    expect(body.data.counts).toEqual({
      pending_reason: 10,
      recorded: 30,
      under_review: 20,
      final: 70,
    });
    expect(body.data.total).toBe(130);
  });

  it("counts an under_review fault of the running week as under review, not as points", async () => {
    const res = await get(
      build([
        { status: "under_review", at: "2026-12-15T09:00:00.000Z", points: 4 },
        { status: "final", at: "2026-12-14T09:00:00.000Z", points: 3 },
        // Final but outside the running week: never in this week's points.
        { status: "final", at: "2026-12-13T23:59:00.000Z", points: 5 },
        // Final but cancelled: points do not count.
        { status: "final", at: "2026-12-15T10:00:00.000Z", points: 7, outcome: "waived_system" },
      ]),
      "/faults/summary",
    );
    const body = FaultSummaryResponseSchema.parse(res.json());
    if (!body.ok) throw new Error("expected ok");
    expect(body.data.weekFirstDay).toBe("2026-12-14");
    expect(body.data.weekUnderReviewCount).toBe(1);
    expect(body.data.counts.under_review).toBe(1);
    expect(body.data.weekCountedPoints).toBe(3);
  });

  it.each([
    // status, outcome, counted points of the running week (ADR 0112, amends ADR 0100)
    ["recorded", null, 2],
    ["final", "kept", 2],
    ["final", "waived_system", 0],
    ["under_review", null, 0],
    ["pending_reason", null, 0],
  ] as const)(
    "a %s fault (%s) of the running week counts %s points",
    async (status, outcome, expected) => {
      const res = await get(
        build([{ status, outcome, at: "2026-12-15T09:00:00.000Z" }]),
        "/faults/summary",
      );
      const body = FaultSummaryResponseSchema.parse(res.json());
      if (!body.ok) throw new Error("expected ok");
      expect(body.data.weekCountedPoints).toBe(expected);
    },
  );

  it("counts a recorded fault together with final faults and leaves out another week", async () => {
    const res = await get(
      build([
        { status: "recorded", at: "2026-12-14T09:12:00.000Z", points: 1 },
        { status: "final", at: "2026-12-15T09:00:00.000Z", points: 3 },
        { status: "recorded", at: "2026-12-13T09:00:00.000Z", points: 9 },
        { status: "under_review", at: "2026-12-15T10:00:00.000Z", points: 4 },
      ]),
      "/faults/summary",
    );
    const body = FaultSummaryResponseSchema.parse(res.json());
    if (!body.ok) throw new Error("expected ok");
    expect(body.data.weekCountedPoints).toBe(4);
  });

  it.each([
    [0, null],
    [5, null],
    [6, { points: 6, amountVnd: 20000 }],
    [13, { points: 12, amountVnd: 50000 }],
    [20, { points: 20, amountVnd: 100000 }],
  ])("tier reached for %i counted points", async (points, tier) => {
    const specs: Spec[] =
      points === 0 ? [] : [{ status: "final", at: "2026-12-15T09:00:00.000Z", points }];
    const body = FaultSummaryResponseSchema.parse(
      (await get(build(specs), "/faults/summary")).json(),
    );
    if (!body.ok) throw new Error("expected ok");
    expect(body.data.tierReached).toEqual(tier);
    expect(body.data.scaleMax).toBe(20);
  });

  it("shows the quota left per type and the clean week streak", async () => {
    const reward = {
      weekId: "w",
      firstDay: "2026-12-07",
      clean: true,
      unlocked: false,
      cleanWeeks: 2,
      settingsSnapshot: { cleanStreakDays: 14 },
      faultIdsConsidered: [],
      event: null,
      published: true,
    } as unknown as RewardWeekRecord;
    const app = build(
      [
        { status: "recorded", at: "2026-12-15T09:00:00.000Z", honest: true, type: "no_face" },
        { status: "recorded", at: "2026-12-15T10:00:00.000Z", honest: true, type: "no_face" },
        { status: "recorded", at: "2026-12-15T11:00:00.000Z", honest: false, type: "no_face" },
      ],
      [],
      [reward],
    );
    const body = FaultSummaryResponseSchema.parse((await get(app, "/faults/summary")).json());
    if (!body.ok) throw new Error("expected ok");
    expect(body.data.reasonQuotaLeft.no_face).toBe(1);
    expect(body.data.reasonQuotaLeft.camera_off).toBe(3);
    expect(body.data.cleanWeekStreak).toBe(2);
  });

  it("has a zero streak when the directly preceding week is missing", async () => {
    const reward = {
      weekId: "w",
      firstDay: "2026-11-30",
      clean: true,
      cleanWeeks: 2,
    } as unknown as RewardWeekRecord;
    const body = FaultSummaryResponseSchema.parse(
      (await get(build([], [], [reward]), "/faults/summary")).json(),
    );
    if (!body.ok) throw new Error("expected ok");
    expect(body.data.cleanWeekStreak).toBe(0);
  });
});

describe("GET /faults filters", () => {
  const specs: Spec[] = [
    { status: "final", at: "2026-12-14T09:00:00.000Z" },
    { status: "final", at: "2026-12-15T09:00:00.000Z" },
    { status: "final", at: "2026-12-08T09:00:00.000Z" },
    { status: "recorded", at: "2026-12-15T10:00:00.000Z" },
  ];
  const ids = async (url: string) => {
    const body = ListFaultsResponseSchema.parse((await get(build(specs), url)).json());
    if (!body.ok) throw new Error("expected ok");
    return body.data.faults;
  };

  it("returns only faults with the status and in the week", async () => {
    const faults = await ids("/faults?status=final&week=2026-12-14");
    expect(faults.map((f) => f.occurredAt)).toEqual([
      "2026-12-15T09:00:00.000Z",
      "2026-12-14T09:00:00.000Z",
    ]);
  });

  it("filters by status alone and by week alone", async () => {
    expect(await ids("/faults?status=recorded")).toHaveLength(1);
    expect(await ids("/faults?week=2026-12-08")).toHaveLength(2);
  });

  it("pages a filtered list without gaps", async () => {
    const app = build(specs);
    const first = (await get(app, "/faults?status=final&limit=2")).json();
    expect(first.data.faults).toHaveLength(2);
    expect(first.data.nextCursor).not.toBeNull();
    const second = (
      await get(app, `/faults?status=final&limit=2&cursor=${first.data.nextCursor}`)
    ).json();
    expect(second.data.faults).toHaveLength(1);
    expect(second.data.nextCursor).toBeNull();
  });

  it.each(["/faults?status=bogus", "/faults?week=14-12-2026"])("refuses %s", async (url) => {
    const res = await get(build(specs), url);
    expect(res.statusCode).toBe(400);
  });
});

describe("GET /faults/summary today (ADR 0113)", () => {
  const todayOf = async (app: ReturnType<typeof build>) => {
    const body = FaultSummaryResponseSchema.parse((await get(app, "/faults/summary")).json());
    if (!body.ok) throw new Error("expected ok");
    return body.data.today;
  };

  it("is the UTC day of the clock when no calendar is known", async () => {
    expect(await todayOf(build([]))).toBe("2026-12-16");
  });

  it.each([
    ["Asia/Ho_Chi_Minh", "2026-12-16T20:00:00.000Z", "2026-12-17"],
    ["Asia/Ho_Chi_Minh", "2026-12-16T16:59:00.000Z", "2026-12-16"],
    ["UTC", "2026-12-16T23:59:00.000Z", "2026-12-16"],
  ])("is the local day in %s at %s", async (timeZone, at, expected) => {
    const app = createApp(config, {
      faultStore: new InMemoryFaultStore(),
      rewardStore: new InMemoryRewardStore(),
      now: () => new Date(at),
      readWeekCalendar: async () => ({ timeZone, weekStartDay: "monday" }),
    });
    expect(await todayOf(app as never)).toBe(expected);
  });
});
