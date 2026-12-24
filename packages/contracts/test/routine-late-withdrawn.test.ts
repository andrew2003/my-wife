/** #1644: `schedule` takes back a wake fault it raised (ADR 0153). */
import { describe, expect, it } from "vitest";
import { EVENT_REGISTRY, parseEvent } from "../src/index";

const event = (payload: Record<string, unknown>) => ({
  id: "routine-late-withdrawn-wake-u1-2026-11-24",
  type: "routine.late_withdrawn",
  occurredAt: "2026-11-23T23:18:00.000Z",
  userId: "u1",
  schemaVersion: 1,
  payload,
});
const payload = {
  routine: "wake",
  faultType: "wake_late",
  occurredAt: "2026-11-23T23:16:00.000Z",
  minutesLate: 16,
};

describe("routine.late_withdrawn", () => {
  it("is published by schedule and names the report it takes back", () => {
    expect(parseEvent(event(payload)).success).toBe(true);
    expect(EVENT_REGISTRY["routine.late_withdrawn"].publisher).toBe("schedule");
  });

  it("refuses a payload without the lateness that identifies the fault", () => {
    const { minutesLate: _omitted, ...rest } = payload;
    expect(parseEvent(event(rest)).success).toBe(false);
  });
});
