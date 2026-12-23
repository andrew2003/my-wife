import { describe, expect, it } from "vitest";
import type { EventEnvelope, EventPayload } from "@my-wife/contracts";
import {
  DEFAULT_FAULT_SETTINGS,
  InMemoryFaultStore,
  createFaultService,
  type FaultSettings,
} from "../src/fault";
import { askAtOnce } from "./fault-fixtures";

const USER = "11111111-1111-4111-8111-111111111111";
const REASON = "55555555-5555-4555-8555-555555555555";
const T0 = new Date("2026-11-26T03:00:00.000Z");
const HOUR = 3_600_000;
const LATER = new Date(T0.getTime() + 60 * 24 * HOUR);

type Detected = EventPayload<"fault.detected">;

function setup(initialGlobal: number) {
  const state = { global: initialGlobal };
  const store = new InMemoryFaultStore();
  let n = 0;
  const svc = askAtOnce(
    createFaultService({
      store,
      newId: () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`,
      readSettings: async (): Promise<FaultSettings> => ({
        ...DEFAULT_FAULT_SETTINGS,
        weights: { ...DEFAULT_FAULT_SETTINGS.weights, routine_missed: state.global },
      }),
      publish: async () => {},
    }),
  );
  const detect = (over: Partial<Detected>) =>
    svc.onFaultDetected(
      {
        id: "44444444-4444-4444-8444-444444444444",
        type: "fault.detected",
        userId: USER,
        occurredAt: T0.toISOString(),
        schemaVersion: 1,
        payload: {
          signalRef: "sig-1",
          type: "routine_missed",
          occurredAt: T0.toISOString(),
          reason: "none",
          reasonRef: null,
          reasonKind: null,
          overlapsOutage: false,
          ...over,
        },
      } as EventEnvelope,
      T0,
    );
  return { state, store, svc, detect };
}

// snapshot: weight stored at detection; global: weight setting at rescoring time.
const weights = [
  { name: "snapshot 6 vs global 1", snapshot: 6, global: 1 },
  { name: "snapshot 6 vs global changed to 9", snapshot: 6, global: 9 },
  { name: "snapshot 0 vs global 1", snapshot: 0, global: 1 },
];

describe("rescoring keeps the weight snapshot", () => {
  describe.each(weights)("$name", ({ snapshot, global }) => {
    const half = Math.floor((snapshot * 50 + 50) / 100);

    it("honest reason through answer", async () => {
      const { svc, store, detect, state } = setup(1);
      await detect({ weight: snapshot });
      state.global = global;
      await svc.answer(USER, store.list(USER)[0]!.id, { reasonRef: REASON, evidenceCount: 0 }, T0);
      expect(store.list(USER)[0]).toMatchObject({ weightSnapshot: snapshot, points: half });
    });

    it("quota-exceeded reason through answer scores silent", async () => {
      const { svc, store, detect, state } = setup(1);
      await detect({ weight: snapshot });
      state.global = global;
      // Fill the weekly quota with honest routine_missed faults first.
      for (let i = 0; i < DEFAULT_FAULT_SETTINGS.quotaPerWeek; i++) {
        await detect({
          signalRef: `q${i}`,
          weight: snapshot,
          reason: "given",
          reasonRef: REASON,
          reasonKind: "water",
          occurredAt: new Date(T0.getTime() - (i + 1) * 1000).toISOString(),
        });
      }
      const target = store.list(USER).find((f) => f.signalRef === "sig-1")!;
      await svc.answer(USER, target.id, { reasonRef: REASON, evidenceCount: 0 }, T0);
      const after = store.list(USER).find((f) => f.signalRef === "sig-1")!;
      expect(after).toMatchObject({ weightSnapshot: snapshot, points: snapshot });
    });

    it("deadline settlement of a silent fault scores full snapshot points", async () => {
      const { svc, store, detect, state } = setup(1);
      await detect({ weight: snapshot });
      state.global = global;
      await svc.runJob(LATER);
      expect(store.list(USER)[0]).toMatchObject({ status: "final", points: snapshot });
    });

    const reviews = [
      { outcome: "accepted", points: 0 },
      { outcome: "partly_accepted", points: half },
      { outcome: "kept", points: snapshot },
    ] as const;
    it.each(reviews)("review outcome $outcome", async ({ outcome, points }) => {
      const { svc, store, detect, state } = setup(1);
      await detect({ weight: snapshot });
      state.global = global;
      const id = store.list(USER)[0]!.id;
      await svc.answer(USER, id, { reasonRef: REASON, evidenceCount: 1 }, T0);
      await svc.finishReview(USER, id, outcome, T0);
      expect(store.list(USER)[0]).toMatchObject({
        status: "final",
        outcome,
        weightSnapshot: snapshot,
        points,
      });
    });
  });
});
