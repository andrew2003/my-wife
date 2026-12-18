import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { WeeklyPenaltiesResponseSchema } from "@my-wife/contracts";
import { createApp } from "../src/app";
import { InMemoryFaultStore, type FaultLedgerEntry } from "../src/fault";
import { InMemoryPenaltyStore, type PenaltyLedgerEntry } from "../src/penalty";
import { InMemoryPenaltyDebtStore } from "../src/penalty-source";
import { InMemoryWeeklyPenaltyStore, type WeeklyPenaltyRecord } from "../src/weekly-fault-penalty";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const USER = "11111111-1111-4111-8111-111111111111";
const OTHER = "99999999-9999-4999-8999-999999999999";
const CAT_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
const CAT_B = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2";
const RECEIPT = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1";
const THRESHOLDS = [
  { points: 3, amountVnd: 50_000 },
  { points: 6, amountVnd: 100_000 },
];

const id = (prefix: string, n: number) =>
  `${prefix}0000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function record(n: number, firstDay: string, over: Partial<WeeklyPenaltyRecord> = {}) {
  return {
    id: id("c", n),
    weekId: `w-${firstDay}`,
    firstDay,
    sourceEventId: `e-${n}`,
    computedAt: "2026-12-01T00:00:00.000Z",
    points: 0,
    faultIds: [],
    thresholds: THRESHOLDS,
    weeklyCapVnd: 200_000,
    carriedInVnd: 0,
    rawPenaltyVnd: 0,
    issuedVnd: 0,
    carryOutVnd: 0,
    penaltyId: null,
    ...over,
  } as WeeklyPenaltyRecord;
}

function penalty(n: number, firstDay: string, amountVnd: number): PenaltyLedgerEntry {
  return {
    id: id("d", n),
    source: "monitoring",
    amountVnd,
    status: "due",
    dueDate: "2026-12-10T00:00:00.000Z",
    transferCode: `MW-PH-C3W${n}-GT`,
    sourceKey: `monitoring:w-${firstDay}`,
    auditRefs: [],
    issuedAt: "2026-12-01T00:00:00.000Z",
    contractId: null,
    weekFirstDay: firstDay,
  };
}

function fault(n: number, weekFirstDay: string, outcome: string | null, points = 1) {
  return {
    id: id("f", n),
    type: "camera_off",
    occurredAt: `${weekFirstDay}T10:00:00.000Z`,
    signalRef: `sig-${n}`,
    reasonRef: null,
    weightSnapshot: 1,
    points,
    status: outcome ? "final" : "recorded",
    outcome,
    faultDeadline: "2026-12-30T00:00:00.000Z",
    waiver: null,
    systemCause: null,
    honestReason: false,
    weekFirstDay,
  } as FaultLedgerEntry;
}

type Setup = {
  weeks: WeeklyPenaltyRecord[];
  penalties?: PenaltyLedgerEntry[];
  paid?: { penaltyId: string; at: string; receiptId: string }[];
  deductions?: { penaltyId: string; deductions: { categoryId: string; amountVnd: number }[] }[];
  faults?: FaultLedgerEntry[];
  names?: Record<string, string>;
  user?: string | null;
};

async function call(s: Setup) {
  const weeklyPenaltyStore = new InMemoryWeeklyPenaltyStore();
  const penaltyStore = new InMemoryPenaltyStore();
  const penaltyDebtStore = new InMemoryPenaltyDebtStore();
  const faultStore = new InMemoryFaultStore();
  for (const w of s.weeks) weeklyPenaltyStore.insertOnce(USER, w);
  weeklyPenaltyStore.insertOnce(OTHER, record(99, "2026-11-23", { issuedVnd: 777_000 }));
  for (const p of s.penalties ?? []) {
    penaltyStore.insertOnce(USER, p, { id: `a-${p.id}`, penaltyId: p.id } as never);
  }
  const other = penalty(98, "2026-11-23", 777_000);
  penaltyStore.insertOnce(OTHER, other, { id: "a-other", penaltyId: other.id } as never);
  for (const p of s.paid ?? []) {
    await penaltyStore.markPaid(
      USER,
      p.penaltyId,
      { bankTransactionRef: `ref-${p.receiptId}`, transactionId: p.receiptId },
      {
        id: `p-${p.penaltyId}`,
        penaltyId: p.penaltyId,
        action: "penalty.paid",
        at: p.at,
        detail: {},
      },
    );
  }
  for (const d of s.deductions ?? []) {
    penaltyDebtStore.insertOnce(USER, {
      id: `r-${d.penaltyId}`,
      penaltyId: d.penaltyId,
      at: "2026-12-01T00:00:00.000Z",
      carriedInVnd: 0,
      penaltyVnd: d.deductions.reduce((sum, x) => sum + x.amountVnd, 0),
      deductions: d.deductions,
      shortfallVnd: 0,
    });
  }
  for (const f of s.faults ?? []) {
    faultStore.insertOnce(USER, f, { id: `a-${f.id}` } as never);
  }
  const app = createApp(config, {
    weeklyPenaltyStore,
    penaltyStore,
    penaltyDebtStore,
    faultStore,
    ...(s.names
      ? {
          readCategoryNames: async (_u: string, ids: readonly string[]) =>
            Object.fromEntries(
              ids.flatMap((i) => {
                const name = s.names?.[i];
                return name ? [[i, name]] : [];
              }),
            ),
        }
      : {}),
    now: () => new Date("2026-12-10T00:00:00.000Z"),
  });
  const user = s.user === undefined ? USER : s.user;
  return app.inject({
    method: "GET",
    url: "/penalties/weeks",
    headers: user ? { "x-user-id": user } : {},
  });
}

async function data(s: Setup) {
  const res = await call(s);
  expect(res.statusCode).toBe(200);
  const body = WeeklyPenaltiesResponseSchema.parse(res.json());
  if (!body.ok) throw new Error("expected ok");
  return body.data;
}

const THREE_WEEKS: Setup = {
  weeks: [
    record(1, "2026-11-09", {
      points: 4,
      rawPenaltyVnd: 50_000,
      issuedVnd: 50_000,
      penaltyId: id("d", 1),
    }),
    record(2, "2026-11-16"),
    record(3, "2026-11-23", {
      points: 7,
      rawPenaltyVnd: 100_000,
      issuedVnd: 100_000,
      penaltyId: id("d", 3),
    }),
  ],
  penalties: [penalty(1, "2026-11-09", 50_000), penalty(3, "2026-11-23", 100_000)],
  deductions: [
    { penaltyId: id("d", 1), deductions: [{ categoryId: CAT_A, amountVnd: 50_000 }] },
    {
      penaltyId: id("d", 3),
      deductions: [
        { categoryId: CAT_A, amountVnd: 60_000 },
        { categoryId: CAT_B, amountVnd: 40_000 },
      ],
    },
  ],
};

describe("GET /penalties/weeks deduction names", () => {
  it("names each deduction, null when budget does not know the category", async () => {
    const out = await data({ ...THREE_WEEKS, names: { [CAT_A]: "Entertainment" } });
    expect(out.weeks[0]?.deductions).toEqual([
      { categoryId: CAT_A, categoryName: "Entertainment", amountVnd: 60_000 },
      { categoryId: CAT_B, categoryName: null, amountVnd: 40_000 },
    ]);
  });

  it("answers null names when no name reader is wired", async () => {
    const out = await data(THREE_WEEKS);
    expect(out.weeks[2]?.deductions).toEqual([
      { categoryId: CAT_A, categoryName: null, amountVnd: 50_000 },
    ]);
  });
});

describe("GET /penalties/weeks", () => {
  it("returns one row per closed week, newest week first, including the week with no penalty", async () => {
    const out = await data(THREE_WEEKS);
    expect(out.weeks.map((w) => w.firstDay)).toEqual(["2026-11-23", "2026-11-16", "2026-11-09"]);
    expect(out.weeks[0]).toMatchObject({
      weekId: "w-2026-11-23",
      points: 7,
      tierPoints: 6,
      issuedVnd: 100_000,
      status: "due",
      transferCode: "MW-PH-C3W3-GT",
      dueDate: "2026-12-10T00:00:00.000Z",
      deductions: [
        { categoryId: CAT_A, categoryName: null, amountVnd: 60_000 },
        { categoryId: CAT_B, categoryName: null, amountVnd: 40_000 },
      ],
      paidAt: null,
      matchedReceiptId: null,
    });
    expect(out.weeks[1]).toEqual({
      weekId: "w-2026-11-16",
      firstDay: "2026-11-16",
      points: 0,
      tierPoints: null,
      waivedCount: 0,
      issuedVnd: 0,
      status: "none",
      penaltyId: null,
      transferCode: null,
      dueDate: null,
      deductions: [],
      paidAt: null,
      matchedReceiptId: null,
    });
    expect(out.weeks[2]).toMatchObject({ points: 4, tierPoints: 3, issuedVnd: 50_000 });
  });

  it("returns the paid date, the matched receipt and the paid total of the fund", async () => {
    const out = await data({
      ...THREE_WEEKS,
      paid: [{ penaltyId: id("d", 1), at: "2026-11-20T08:30:00.000Z", receiptId: RECEIPT }],
    });
    const paid = out.weeks.find((w) => w.firstDay === "2026-11-09")!;
    expect(paid).toMatchObject({
      status: "paid",
      paidAt: "2026-11-20T08:30:00.000Z",
      matchedReceiptId: RECEIPT,
    });
    expect(out.paidTotalVnd).toBe(50_000);
    expect(out.weeks.find((w) => w.firstDay === "2026-11-23")!.status).toBe("due");
  });

  const tiers = [
    { points: 0, tier: null },
    { points: 2, tier: null },
    { points: 3, tier: 3 },
    { points: 5, tier: 3 },
    { points: 6, tier: 6 },
    { points: 40, tier: 6 },
  ];
  it.each(tiers)("tier reached for $points points is $tier", async ({ points, tier }) => {
    const out = await data({ weeks: [record(1, "2026-11-09", { points })] });
    expect(out.weeks[0]!.tierPoints).toBe(tier);
  });

  it("counts the faults of the week that were waived or overturned, not the counted ones", async () => {
    const out = await data({
      weeks: [record(1, "2026-11-09", { points: 1 }), record(2, "2026-11-16")],
      faults: [
        fault(1, "2026-11-09", "kept"),
        fault(2, "2026-11-09", "waived_system", 0),
        fault(3, "2026-11-09", "accepted", 0),
        fault(4, "2026-11-09", null),
        fault(5, "2026-11-16", "waived_system", 0),
      ],
    });
    expect(out.weeks.map((w) => [w.firstDay, w.waivedCount])).toEqual([
      ["2026-11-16", 1],
      ["2026-11-09", 2],
    ]);
  });

  it("sums the paid penalties of the user only, whatever their source", async () => {
    const out = await data({
      ...THREE_WEEKS,
      paid: [
        { penaltyId: id("d", 1), at: "2026-11-20T08:30:00.000Z", receiptId: RECEIPT },
        { penaltyId: id("d", 3), at: "2026-12-02T08:30:00.000Z", receiptId: id("b", 2) },
      ],
    });
    expect(out.paidTotalVnd).toBe(150_000);
  });

  it("is empty with a zero total when no week is closed", async () => {
    expect(await data({ weeks: [] })).toEqual({ weeks: [], paidTotalVnd: 0 });
  });

  it("requires the forwarded user id", async () => {
    expect((await call({ weeks: [], user: null })).statusCode).toBe(401);
  });
});
