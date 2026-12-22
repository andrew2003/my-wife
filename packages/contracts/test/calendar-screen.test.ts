import { describe, expect, it } from "vitest";
import {
  CalendarReturnDestinationSchema,
  CalendarStatusResponseSchema,
  StartLinkRequestSchema,
  SyncCalendarNowRequestSchema,
} from "../src";

const provider = { connected: false, lastSyncedAt: null, lastResult: null, accountLabel: null };

describe("calendar connection screen contracts (ADR 0132)", () => {
  it("requires the next sync time and each account label", () => {
    const data = { google: provider, apple: provider, nextAutoSyncAt: null };
    expect(CalendarStatusResponseSchema.safeParse({ ok: true, data }).success).toBe(true);
    const missing = { google: provider, apple: provider };
    expect(CalendarStatusResponseSchema.safeParse({ ok: true, data: missing }).success).toBe(false);
  });

  it("takes a return destination from the fixed list only", () => {
    expect(CalendarReturnDestinationSchema.options).toEqual(["setup", "calendar"]);
    const bad = { target: "calendar", returnTo: "/settings" };
    expect(StartLinkRequestSchema.safeParse(bad).success).toBe(false);
  });

  it("refuses unknown fields on sync now", () => {
    expect(SyncCalendarNowRequestSchema.safeParse({}).success).toBe(true);
    expect(SyncCalendarNowRequestSchema.safeParse({ provider: "apple" }).success).toBe(true);
    expect(SyncCalendarNowRequestSchema.safeParse({ force: true }).success).toBe(false);
  });
});
