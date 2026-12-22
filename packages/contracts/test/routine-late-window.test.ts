/** MW-588: `routine.late_detected` may carry the check-in window (ADR 0133). */
import { describe, expect, it } from "vitest";
import { parseEvent } from "../src";

const event = (extra: object) => ({
  id: "routine-missed-u-dinner-2026-11-26",
  type: "routine.late_detected",
  userId: "11111111-1111-4111-8111-111111111111",
  occurredAt: "2026-11-26T13:31:00.000Z",
  schemaVersion: 1,
  payload: {
    routine: "meal",
    faultType: "routine_missed",
    occurredAt: "2026-11-26T13:30:00.000Z",
    minutesLate: 30,
    ...extra,
  },
});

const window = { from: "2026-11-26T11:30:00.000Z", to: "2026-11-26T13:30:00.000Z" };

describe("routine.late_detected check-in window", () => {
  it.each([
    { name: "without it (older events)", extra: {}, ok: true },
    { name: "with it", extra: { checkinWindow: window }, ok: true },
    { name: "with half of it", extra: { checkinWindow: { from: window.from } }, ok: false },
    {
      name: "with local times",
      extra: { checkinWindow: { from: "18:30", to: "20:30" } },
      ok: false,
    },
  ])("$name", ({ extra, ok }) => {
    const parsed = parseEvent(event(extra));
    expect(parsed.success).toBe(ok);
    if (parsed.success) expect(parsed.data.payload).toMatchObject(extra);
  });
});
