import { describe, expect, it } from "vitest";
import { FaultEntrySchema, PenaltyLedgerEntrySchema, rulesEvents, monitorEvents } from "../src";

const ID = "11111111-1111-4111-8111-111111111111";
const fault = {
  id: ID,
  type: "late_start",
  occurredAt: "2026-12-16T01:15:00.000Z",
  signalRef: "sig",
  reasonRef: null,
  weightSnapshot: 2,
  points: 0,
  status: "pending_reason",
  outcome: null,
  faultDeadline: "2026-12-20T17:00:00.000Z",
  waiver: null,
  systemCause: null,
};
const penalty = {
  id: ID,
  source: "monitoring",
  amountVnd: 20000,
  status: "due",
  dueDate: null,
  transferCode: "MW-PH-MON-x",
  paymentTransactionId: null,
  auditRefs: [],
  contractId: null,
};
const block = {
  title: "Deep work",
  expectedAt: "2026-12-16T01:00:00.000Z",
  actualAt: "2026-12-16T01:15:00.000Z",
  spanSeconds: 900,
};

describe("fault facts and the week", () => {
  const faults: [string, unknown, boolean][] = [
    ["old entry without the new fields", fault, true],
    ["block facts and week", { ...fault, block, weekFirstDay: "2026-12-14" }, true],
    ["no block, week only", { ...fault, block: null, weekFirstDay: "2026-12-14" }, true],
    [
      "block never started",
      { ...fault, block: { ...block, actualAt: null, spanSeconds: null } },
      true,
    ],
    ["empty title", { ...fault, block: { ...block, title: "" } }, false],
    ["negative span", { ...fault, block: { ...block, spanSeconds: -1 } }, false],
    ["fractional span", { ...fault, block: { ...block, spanSeconds: 1.5 } }, false],
    ["bad week day", { ...fault, weekFirstDay: "16/12/2026" }, false],
  ];
  it.each(faults)("FaultEntrySchema: %s", (_n, input, ok) => {
    expect(FaultEntrySchema.safeParse(input).success).toBe(ok);
  });

  const penalties: [string, unknown, boolean][] = [
    ["old entry", penalty, true],
    ["weekly penalty names its week", { ...penalty, weekFirstDay: "2026-12-14" }, true],
    ["no week", { ...penalty, weekFirstDay: null }, true],
    ["bad week day", { ...penalty, weekFirstDay: "Monday" }, false],
  ];
  it.each(penalties)("PenaltyLedgerEntrySchema: %s", (_n, input, ok) => {
    expect(PenaltyLedgerEntrySchema.safeParse(input).success).toBe(ok);
  });

  it("fault.detected accepts block facts and stays valid without them", () => {
    const base = {
      signalRef: "s",
      type: "late_start",
      occurredAt: block.actualAt,
      reason: "none",
      reasonRef: null,
      reasonKind: null,
      overlapsOutage: false,
    };
    const schema = monitorEvents["fault.detected"];
    expect(schema.safeParse(base).success).toBe(true);
    expect(
      schema.safeParse({
        ...base,
        block: { title: block.title, expectedAt: block.expectedAt, actualAt: null },
      }).success,
    ).toBe(true);
    expect(
      schema.safeParse({
        ...base,
        block: { title: "", expectedAt: block.expectedAt, actualAt: null },
      }).success,
    ).toBe(false);
    expect(rulesEvents).toBeDefined();
  });
});
