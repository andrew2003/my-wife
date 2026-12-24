import { describe, expect, it } from "vitest";
import {
  createFaultService,
  DEFAULT_FAULT_SETTINGS,
  InMemoryFaultStore,
  type AnswerInput,
} from "../src/fault";
import { createApp } from "../src/app";
import { config, detected, T0 } from "./fault-fixtures";

const USER = "11111111-1111-4111-8111-111111111111";

async function underReview(quotaPerWeek = DEFAULT_FAULT_SETTINGS.quotaPerWeek) {
  const store = new InMemoryFaultStore();
  const svc = createFaultService({
    store,
    readSettings: async () => ({ ...DEFAULT_FAULT_SETTINGS, quotaPerWeek }),
  });
  await svc.onFaultDetected(detected(USER, "s1"), T0);
  const id = store.list(USER)[0]!.id;
  await svc.answer(
    USER,
    id,
    { reasonRef: null, reasonText: "First", evidenceKind: "message", evidenceCount: 1 },
    T0,
  );
  const fault = store.list(USER)[0]!;
  expect(fault.status).toBe("under_review");
  return { store, svc, id, fault };
}

const honestCount = (store: InMemoryFaultStore) =>
  store.countHonest(USER, "camera_off", new Date(0), new Date("2100-01-01T00:00:00.000Z"));

describe("a reason without files on a fault under review", () => {
  it.each([
    [
      "a typed reason",
      { reasonRef: null, reasonText: "  Second  ", evidenceCount: 0 },
      { reasonText: "Second", reasonRef: "new" },
    ],
    [
      "a typed reason with its reference",
      { reasonRef: "ref-2", reasonText: "Second", evidenceCount: 0 },
      { reasonText: "Second", reasonRef: "ref-2" },
    ],
    [
      "a reason reference alone",
      { reasonRef: "ref-3", evidenceCount: 0 },
      { reasonText: "First", reasonRef: "ref-3" },
    ],
  ] satisfies [string, AnswerInput, { reasonText: string; reasonRef: string }][])(
    "stores %s with one audit record and changes nothing else",
    async (_n, input, expected) => {
      for (const quota of [DEFAULT_FAULT_SETTINGS.quotaPerWeek, 0]) {
        const { store, svc, id, fault } = await underReview(quota);
        const auditBefore = store.audit(USER).length;
        const usedBefore = honestCount(store);

        const result = await svc.answer(USER, id, input, T0);

        const reasonRef = expected.reasonRef === "new" ? expect.any(String) : expected.reasonRef;
        const stored = store.list(USER)[0]!;
        expect(result).toEqual({ ok: true, fault: stored });
        expect(stored).toEqual({ ...fault, reasonText: expected.reasonText, reasonRef });
        if (expected.reasonRef === "new") expect(stored.reasonRef).not.toBe(fault.reasonRef);
        expect(honestCount(store)).toBe(usedBefore);
        expect(store.audit(USER)).toHaveLength(auditBefore + 1);
        const record = store.audit(USER).at(-1)!;
        expect(record).toMatchObject({ faultId: id, action: "fault.under_review" });
        expect(record.detail).toMatchObject({
          from: "under_review",
          reasonRef: stored.reasonRef,
          evidenceCount: 0,
          points: fault.points,
          honest: fault.honestReason,
        });
        expect(record.detail).not.toHaveProperty("evidenceKind");
        if ("reasonText" in input) {
          expect(record.detail).toMatchObject({ reasonText: expected.reasonText });
        }
      }
    },
  );

  it("writes nothing when nothing new is sent", async () => {
    const { store, svc, id, fault } = await underReview();
    const auditBefore = store.audit(USER).length;
    const result = await svc.answer(USER, id, { reasonRef: null, evidenceCount: 0 }, T0);
    expect(result).toEqual({ ok: true, fault });
    expect(store.audit(USER)).toHaveLength(auditBefore);
  });

  it.each([
    ["at its deadline", 0, false],
    ["past its deadline", 1, false],
    ["already final", null, true],
  ])("refuses a fault %s and stores nothing", async (_n, afterDeadlineMs, finish) => {
    const { store, svc, id, fault } = await underReview();
    if (finish) await svc.finishReview(USER, id, "kept", T0);
    const now =
      afterDeadlineMs === null ? T0 : new Date(Date.parse(fault.faultDeadline) + afterDeadlineMs);
    const result = await svc.answer(
      USER,
      id,
      { reasonRef: null, reasonText: "Late", evidenceCount: 0 },
      now,
    );
    expect(result).toEqual({ ok: false, error: "rules.fault_final" });
    expect(store.list(USER)[0]).toMatchObject({
      reasonText: "First",
      reasonRef: fault.reasonRef,
    });
    expect(store.audit(USER).map((a) => a.detail)).not.toContainEqual(
      expect.objectContaining({ reasonText: "Late" }),
    );
  });

  it("is stored by the answer route", async () => {
    const { store, id } = await underReview();
    const app = createApp(config, { faultStore: store, now: () => T0 });
    const res = await app.inject({
      method: "POST",
      url: `/faults/${id}/answer`,
      headers: { "x-user-id": USER },
      payload: { reasonText: "From the card", evidenceKind: null, files: [] },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.fault).toMatchObject({
      status: "under_review",
      reasonText: "From the card",
      evidenceKind: "message",
      evidenceCount: 1,
    });
    expect(store.list(USER)[0]!.reasonText).toBe("From the card");
  });
});
