/** MW-579: `routine.late_detected` becomes exactly one fault (spec 22 section 1, spec 12). */
import { describe, expect, it } from "vitest";
import type { EventEnvelope } from "@my-wife/contracts";
import { createApp } from "../src/app";
import { createEvidenceService, InMemoryEvidenceStore } from "../src/evidence";
import { CONSUMER_GROUPS, EVENT_ROUTES, routineDrainTarget } from "../src/event-streams";
import { createDrizzleStores } from "../src/drizzle-stores";
import { createFaultService, InMemoryFaultStore } from "../src/fault";
import { createProductionDeps } from "../src/production";
import { createFaultSettingsReader } from "../src/settings-reader";
import { config } from "./fault-fixtures";

const USER = "11111111-1111-4111-8111-111111111111";
const REASON = "55555555-5555-4555-8555-555555555555";
const DAY = "2026-11-26";
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.from("x")]);
const at = (time: string) => new Date(`${DAY}T${time}.000Z`);

type Late = {
  id?: string;
  routine: string;
  faultType: string;
  occurredAt: string;
  minutesLate: number;
  weight?: number;
  checkinWindow?: { from: string; to: string };
};

const late = ({ id, occurredAt, ...p }: Late): EventEnvelope =>
  ({
    id: id ?? `late-${p.faultType}-${occurredAt}`,
    type: "routine.late_detected",
    userId: USER,
    occurredAt,
    schemaVersion: 1,
    payload: { ...p, occurredAt },
  }) as EventEnvelope;

const WAKE: Late = {
  routine: "wake",
  faultType: "wake_late",
  occurredAt: at("06:20:30").toISOString(),
  minutesLate: 20,
};
const BEDTIME: Late = {
  routine: "sleep",
  faultType: "bedtime_missed",
  occurredAt: at("23:40:10").toISOString(),
  minutesLate: 40,
};
const DINNER: Late = {
  id: `routine-missed-${USER}-dinner-${DAY}`,
  routine: "meal",
  faultType: "routine_missed",
  occurredAt: at("20:00:00").toISOString(),
  minutesLate: 30,
};

function setup(now = at("23:59:00")) {
  const faultStore = new InMemoryFaultStore();
  const published: EventEnvelope[] = [];
  const app = createApp(config, {
    faultStore,
    now: () => now,
    publish: (e) => void published.push(e),
  });
  const post = (event: object) =>
    app.inject({ method: "POST", url: "/events/routine-late", payload: event });
  return { app, faultStore, published, post };
}

describe("routine.late_detected opens one fault", () => {
  it.each([
    { name: "wake", event: WAKE, type: "wake_late", weight: 2 },
    { name: "bedtime", event: BEDTIME, type: "bedtime_missed", weight: 1 },
    { name: "dinner", event: DINNER, type: "routine_missed", weight: 1 },
    { name: "own weight", event: { ...DINNER, weight: 5 }, type: "routine_missed", weight: 5 },
    { name: "weight zero", event: { ...DINNER, weight: 0 }, type: "routine_missed", weight: 0 },
  ])("$name: $type, pending_reason, with audit and event", async ({ event, type, weight }) => {
    const s = setup();
    const res = await s.post(late(event));
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toEqual({ status: "pending_reason", duplicate: false });
    const [fault, ...rest] = s.faultStore.list(USER);
    expect(rest).toEqual([]);
    expect(fault).toMatchObject({
      type,
      occurredAt: event.occurredAt,
      weightSnapshot: weight,
      points: 0,
      status: "pending_reason",
      outcome: null,
    });
    expect(Date.parse(fault!.faultDeadline)).toBeGreaterThan(Date.parse(event.occurredAt));
    expect(s.faultStore.audit(USER)).toEqual([
      expect.objectContaining({
        faultId: fault!.id,
        action: "fault.opened",
        detail: expect.objectContaining({
          sourceEventId: late(event).id,
          routine: event.routine,
          minutesLate: event.minutesLate,
        }),
      }),
    ]);
    expect(s.published.map((e) => e.type)).toEqual(["fault.opened"]);
  });

  it.each([
    { name: "the same event again", first: DINNER, second: DINNER },
    {
      name: "the same wake-up under another id (a second challenge that morning)",
      first: WAKE,
      second: { ...WAKE, occurredAt: at("06:25:10").toISOString(), minutesLate: 25 },
    },
    {
      name: "the same night under another id",
      first: BEDTIME,
      second: {
        ...BEDTIME,
        id: "other",
        occurredAt: at("23:50:00").toISOString(),
        minutesLate: 50,
      },
    },
  ])("counts once: $name", async ({ first, second }) => {
    const s = setup();
    await s.post(late(first));
    const res = await s.post(late(second));
    expect(res.json().data).toMatchObject({ duplicate: true });
    expect(s.faultStore.list(USER)).toHaveLength(1);
    expect(s.faultStore.audit(USER)).toHaveLength(1);
    expect(s.published).toHaveLength(1);
  });

  it("counts two meals with the same deadline separately", async () => {
    const s = setup();
    await s.post(late(DINNER));
    await s.post(late({ ...DINNER, id: `routine-missed-${USER}-snack-${DAY}` }));
    expect(s.faultStore.list(USER)).toHaveLength(2);
  });

  it.each([
    { name: "a monitor fault type", event: { ...DINNER, faultType: "camera_off" } },
    { name: "a wake type on a meal", event: { ...DINNER, faultType: "wake_late" } },
    { name: "routine_missed on sleep", event: { ...BEDTIME, faultType: "routine_missed" } },
    { name: "no lateness", event: { ...DINNER, minutesLate: 0 } },
  ])("refuses $name", async ({ event }) => {
    const s = setup();
    expect((await s.post(late(event))).statusCode).toBe(400);
    expect(s.faultStore.list(USER)).toEqual([]);
  });

  it("can be appealed with a reason and evidence, without showing internal fields", async () => {
    const faultStore = new InMemoryFaultStore();
    const app = createApp(config, {
      faultStore,
      now: () => at("20:05:00"),
      evidenceSealKey: Buffer.alloc(32, 1),
      readEvidence: async () => ({
        kind: "message",
        startAt: DINNER.occurredAt,
        endAt: null,
        timeText: "20:00",
        timeSource: "content",
        text: "message 20:00",
        contentMatches: true,
      }),
    });
    await app.inject({ method: "POST", url: "/events/routine-late", payload: late(DINNER) });
    const res = await app.inject({
      method: "POST",
      url: `/faults/${faultStore.list(USER)[0]!.id}/answer`,
      headers: { "x-user-id": USER },
      payload: {
        reasonRef: REASON,
        files: [{ name: "a.png", mimeType: "image/png", dataBase64: PNG.toString("base64") }],
      },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.fault).toMatchObject({ status: "under_review", points: 0 });
    expect(res.json().data.fault).not.toHaveProperty("evidenceSpan");
  });
});

describe("the review compares evidence with the routine's own time", () => {
  async function review(
    event: Late,
    kind: "original_photo" | "night_schedule" | "proof_of_time",
    shownAt: Date,
  ) {
    const faultStore = new InMemoryFaultStore();
    const faults = createFaultService({
      store: faultStore,
      readSettings: createFaultSettingsReader({
        identityUrl: () => "http://identity",
        fetchFn: async () =>
          Response.json({
            ok: true,
            data: { values: { "routine.commit.wake": { grace_minutes: 10 } } },
          }),
      }),
    });
    await faults.onRoutineLate(late(event), at("23:59:00"));
    const evidence = createEvidenceService({
      faults,
      faultStore,
      store: new InMemoryEvidenceStore(),
      reader: async () => ({
        kind,
        startAt: shownAt.toISOString(),
        endAt: null,
        timeText: "t",
        timeSource: "metadata",
        text: "t",
        contentMatches: true,
      }),
      sealKey: Buffer.alloc(32, 1),
    });
    const { id } = faultStore.list(USER)[0]!;
    const submitted = await evidence.submit(
      USER,
      id,
      { reasonRef: REASON, files: [{ name: "a.png", mimeType: "image/png", bytes: PNG }] },
      at("23:59:30"),
    );
    expect(submitted.ok).toBe(true);
    await evidence.review(USER, id, at("23:59:40"));
    return faultStore.list(USER)[0]!.outcome;
  }

  // Woke 20 minutes after 06:00; the user's own wake grace is 10 minutes.
  it.each([
    { shown: "06:09:00", outcome: "accepted" },
    { shown: "06:10:00", outcome: "accepted" },
    { shown: "06:11:00", outcome: "kept" },
    { shown: "06:20:30", outcome: "kept" },
  ])("wake photo captured at $shown is $outcome", async ({ shown, outcome }) => {
    expect(await review(WAKE, "original_photo", at(shown))).toBe(outcome);
  });

  it("wake photo of the day before is kept", async () => {
    const before = new Date("2026-11-25T06:00:00.000Z");
    expect(await review(WAKE, "original_photo", before)).toBe("kept");
  });

  // Dinner window 18:30-20:00, grace 30 minutes.
  const WINDOWED: Late = {
    ...DINNER,
    occurredAt: at("20:30:00").toISOString(),
    checkinWindow: { from: at("18:30:00").toISOString(), to: at("20:30:00").toISOString() },
  };
  it.each([
    { shown: `${DAY}T18:29:00.000Z`, outcome: "kept" },
    { shown: `${DAY}T18:30:00.000Z`, outcome: "accepted" },
    { shown: `${DAY}T19:00:00.000Z`, outcome: "accepted" },
    { shown: `${DAY}T20:30:00.000Z`, outcome: "accepted" },
    { shown: `${DAY}T20:31:00.000Z`, outcome: "kept" },
    { shown: "2026-11-25T19:00:00.000Z", outcome: "kept" },
  ])("proof of dinner at $shown is $outcome", async ({ shown, outcome }) => {
    expect(await review(WINDOWED, "proof_of_time", new Date(shown))).toBe(outcome);
  });

  // An event published before the window existed, or with an unusable one, keeps the instant.
  it.each([
    { name: "no window", event: DINNER, shown: "20:00:00", outcome: "accepted" },
    { name: "no window", event: DINNER, shown: "19:00:00", outcome: "kept" },
    {
      name: "inverted window",
      event: {
        ...DINNER,
        checkinWindow: { from: at("21:00:00").toISOString(), to: at("19:00:00").toISOString() },
      },
      shown: "20:00:00",
      outcome: "accepted",
    },
  ])("$name: proof at $shown is $outcome", async ({ event, shown, outcome }) => {
    expect(await review(event, "proof_of_time", at(shown))).toBe(outcome);
  });

  // Bedtime 23:00, the web still active at 23:40.
  it.each([
    { shown: "23:10:00", outcome: "accepted" },
    { shown: "22:30:00", outcome: "kept" },
  ])("night work at $shown is $outcome", async ({ shown, outcome }) => {
    expect(await review(BEDTIME, "night_schedule", at(shown))).toBe(outcome);
  });
});

describe("the time zone of the wake-up day", () => {
  it.each([
    { name: "the user's", value: "America/New_York", expected: "America/New_York" },
    { name: "the default for an unknown zone", value: "Mars/Base", expected: "Asia/Ho_Chi_Minh" },
    { name: "the default when unset", value: undefined, expected: "Asia/Ho_Chi_Minh" },
  ])("is $name", async ({ value, expected }) => {
    const read = createFaultSettingsReader({
      identityUrl: () => "http://identity",
      fetchFn: async () =>
        Response.json({ ok: true, data: { values: { "calendar.time_zone": value } } }),
    });
    expect((await read(USER)).timeZone).toBe(expected);
  });
});

describe("the bus keeps routine events for rules", () => {
  it("routes the event through its own durable consumer, which finalisation waits for", () => {
    expect(EVENT_ROUTES["routine.late_detected"]).toEqual(["/events/routine-late"]);
    expect(CONSUMER_GROUPS).toContainEqual({
      durable: "rules-routine",
      filter: "routine.late_detected",
    });
    expect(routineDrainTarget("p").durable).toBe("rules-routine");
  });

  it("does not make a fault final before a queued routine event is read", async () => {
    const asked: string[] = [];
    const nats = {
      jetstreamManager: async () => ({
        consumers: {
          info: async (_stream: string, durable: string) => {
            asked.push(durable);
            return { num_pending: 0, num_ack_pending: 0 };
          },
        },
      }),
    };
    const deps = createProductionDeps({
      config,
      env: {},
      nats: nats as never,
      stores: createDrizzleStores({} as never),
    });
    expect(await deps.reasonsConsumedUpTo!(at("12:00:00"))).toBe(true);
    expect(asked).toContain("rules-routine");
  });
});
