import { describe, expect, it } from "vitest";
import { SETTINGS } from "@my-wife/contracts";
import { createApp } from "../src/app";
import { DEFAULT_FAULT_SETTINGS } from "../src/fault";
import { createFaultSettingsReader } from "../src/settings-reader";
import { config, detected, given, MIN, T0 } from "./fault-fixtures";

const USER = "u-settings";

/** Stands for identity `GET /settings`. */
function identity(values: Record<string, unknown>) {
  const state = { values, down: false, calls: [] as { url: string; user: string }[] };
  const fetchFn = async (url: string, init?: RequestInit) => {
    state.calls.push({ url, user: (init?.headers as Record<string, string>)["x-user-id"]! });
    if (state.down) return new Response("no", { status: 500 });
    return Response.json({ ok: true, data: { values: state.values } });
  };
  return { state, fetchFn };
}

const reader = (fetchFn: ReturnType<typeof identity>["fetchFn"]) =>
  createFaultSettingsReader({ identityUrl: () => "http://identity", fetchFn });

describe("createFaultSettingsReader", () => {
  it("maps every fault setting of the user", async () => {
    const { state, fetchFn } = identity({
      "fault.weight.camera_off": 10,
      "fault.weight.no_face": 11,
      "fault.weight.tab_away": 12,
      "fault.weight.wake_late": 13,
      "fault.weight.bedtime_missed": 14,
      "fault.weight.late_start": 15,
      "fault.weight.routine_missed": 16,
      "fault.reason_multiplier_percent.honest": 20,
      "fault.reason_multiplier_percent.silent": 90,
      "reason.quota_per_week": 1,
      "fault.min_answer_hours": 2,
      "monitor.urgent_silent_fault_after_seconds": 30,
      "admin.incident_waiver_default": false,
      "calendar.time_zone": "Europe/Paris",
    });
    expect(await reader(fetchFn)(USER)).toEqual({
      timeZone: "Europe/Paris",
      weights: {
        camera_off: 10,
        heartbeat_lost: 10,
        no_face: 11,
        tab_away: 12,
        wake_late: 13,
        bedtime_missed: 14,
        late_start: 15,
        routine_missed: 16,
      },
      honestPercent: 20,
      silentPercent: 90,
      quotaPerWeek: 1,
      minAnswerHours: 2,
      urgentSilentAfterSeconds: 30,
      incidentWaiver: false,
    });
    expect(state.calls).toEqual([{ url: "http://identity/settings", user: USER }]);
  });

  it("keeps the registry default for a missing or invalid value", async () => {
    const { fetchFn } = identity({ "reason.quota_per_week": -1 });
    expect(await reader(fetchFn)(USER)).toEqual(DEFAULT_FAULT_SETTINGS);
    expect(DEFAULT_FAULT_SETTINGS.quotaPerWeek).toBe(SETTINGS["reason.quota_per_week"].default);
  });

  it("fails instead of scoring with defaults when identity cannot answer", async () => {
    const { state, fetchFn } = identity({});
    state.down = true;
    await expect(reader(fetchFn)(USER)).rejects.toThrow();
  });
});

describe("user settings applied to a scored fault", () => {
  const values = {
    "fault.weight.camera_off": 10,
    "fault.reason_multiplier_percent.honest": 30,
  };

  function setup() {
    const source = identity({ ...values });
    let now = T0;
    const app = createApp(config, { readFaultSettings: reader(source.fetchFn), now: () => now });
    const post = (url: string, payload: object) => app.inject({ method: "POST", url, payload });
    const faults = async () =>
      (await app.inject({ method: "GET", url: "/faults", headers: { "x-user-id": USER } })).json()
        .data.faults;
    return { source, post, faults, app, at: (d: Date) => (now = d) };
  }

  it("scores with the user's weight and multiplier and does not expose the snapshot", async () => {
    const s = setup();
    await s.post("/events/fault-detected", detected(USER, "s1"));
    await s.post("/events/reason-given", given(USER, "s1"));
    const [fault] = await s.faults();
    expect(fault).toMatchObject({ weightSnapshot: 10, points: 3, status: "recorded" });
    expect(fault).not.toHaveProperty("settings");
    expect(fault).not.toHaveProperty("honestReason");
  });

  it("keeps the rules in force at detection after a later change", async () => {
    const s = setup();
    await s.post("/events/fault-detected", detected(USER, "s1"));
    s.source.state.values = { "fault.reason_multiplier_percent.honest": 0 };
    await s.post("/events/reason-given", given(USER, "s1"));
    expect((await s.faults())[0]).toMatchObject({ points: 3 });
  });

  it("answers an error for redelivery while identity is down, then scores", async () => {
    const s = setup();
    s.source.state.down = true;
    const failed = await s.post("/events/fault-detected", detected(USER, "s1"));
    expect(failed.statusCode).toBe(500);
    expect(await s.faults()).toEqual([]);
    s.source.state.down = false;
    s.at(new Date(T0.getTime() + MIN));
    await s.post("/events/fault-detected", detected(USER, "s1"));
    expect((await s.faults())[0]).toMatchObject({ weightSnapshot: 10 });
  });
});
