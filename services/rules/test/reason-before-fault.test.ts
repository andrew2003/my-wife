import { describe, expect, it } from "vitest";
import type { EventEnvelope } from "@my-wife/contracts";
import { createFaultService, DEFAULT_FAULT_SETTINGS, InMemoryFaultStore } from "../src/fault";
import { detected, given, HOUR, MIN, T0 } from "./fault-fixtures";

const USER = "u-early";
const DAY = 24 * HOUR;

function setup(quotaPerWeek = DEFAULT_FAULT_SETTINGS.quotaPerWeek) {
  const store = new InMemoryFaultStore();
  const events: EventEnvelope[] = [];
  const svc = createFaultService({
    store,
    publish: (e) => void events.push(e),
    readSettings: async () => ({ ...DEFAULT_FAULT_SETTINGS, quotaPerWeek }),
  });
  return { svc, store, events };
}

describe("a reason that arrives before its fault", () => {
  const full = DEFAULT_FAULT_SETTINGS.weights.camera_off;
  const cases = [
    {
      name: "is scored honest within the quota",
      quota: 3,
      givenAt: MIN,
      status: "recorded",
      points: 2,
    },
    {
      name: "keeps full points beyond the quota",
      quota: 0,
      givenAt: MIN,
      status: "recorded",
      points: full,
    },
    {
      name: "is ignored when it was given after the fault deadline",
      quota: 3,
      givenAt: 30 * DAY,
      status: "pending_reason",
      points: 0,
    },
  ] as const;

  it.each(cases)("$name", async ({ quota, givenAt, status, points }) => {
    const { svc, store } = setup(quota);
    expect(await svc.onReasonGiven(given(USER, "s1", givenAt), T0)).toEqual({ applied: false });
    await svc.onFaultDetected(detected(USER, "s1"), new Date(T0.getTime() + 2 * MIN));
    expect(store.list(USER)[0]).toMatchObject({
      status,
      points,
      reasonRef: status === "recorded" ? "ticket-s1" : null,
    });
  });

  it("writes an audit record and publishes fault.recorded once, also on redelivery", async () => {
    const { svc, store, events } = setup();
    await svc.onReasonGiven(given(USER, "s1"), T0);
    await svc.onFaultDetected(detected(USER, "s1"), T0);
    await svc.onFaultDetected(detected(USER, "s1"), T0);
    await svc.onReasonGiven(given(USER, "s1"), T0);
    expect(store.audit(USER).map((a) => a.action)).toEqual(["fault.opened", "fault.recorded"]);
    expect(events.map((e) => e.type)).toEqual(["fault.opened", "fault.recorded"]);
  });

  it("is never applied to another user's fault", async () => {
    const { svc, store } = setup();
    await svc.onReasonGiven(given("someone-else", "s1"), T0);
    await svc.onFaultDetected(detected(USER, "s1"), T0);
    expect(store.list(USER)[0]).toMatchObject({ status: "pending_reason", reasonRef: null });
  });
});
