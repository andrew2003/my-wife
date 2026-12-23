import { afterAll, beforeAll, expect, it } from "vitest";
import { SETTINGS, type EventEnvelope } from "@my-wife/contracts";
import { CONSENT_TEXT_VERSIONS } from "../../../services/identity/src/consents";
import { evidenceScreenshot, startTimeWorld, type TimeWorld } from "../support/time-world";

/**
 * Fault life cycle with evidence (docs/spec/12-rules.md sections 2, 3 and 9) on simulated time.
 *
 * The hard signal is a lost camera (the heartbeat stops). Three faults fall in one week of a user
 * in the default zone, Asia/Ho_Chi_Minh:
 *   - Monday, answered with a reason and matching evidence: `pending_reason`, `under_review`,
 *     `final` as `accepted`, so its points are cancelled;
 *   - Monday, never answered: full points, `final` when the week closes;
 *   - Sunday 23:00, answered with evidence of another time: it keeps its minimum answer time past
 *     the week close, so it is still `under_review` then and the week's penalty waits for it.
 */
async function step(name: string, run: () => Promise<void>): Promise<void> {
  try {
    await run();
  } catch (err) {
    throw new Error(`step failed: ${name}`, { cause: err });
  }
}

const START = "2026-12-07T02:00:00.000Z"; // Monday 09:00 local
const FIRST_DAY = "2026-12-07";
/** Monday 00:00 local: the user's week close, the deadline of an ordinary fault. */
const LOCAL_WEEK_CLOSE = "2026-12-13T17:00:00.000Z";
/** `schedule` announces `week.closed` at the end of the UTC days of the week. */
const WEEK_CLOSED_AT = "2026-12-14T00:00:00.000Z";
const SEC = 1000;
const MIN = 60_000;
const HOUR = 60 * MIN;

const WEIGHT = SETTINGS["fault.weight.camera_off"].default;
const FIRST_TIER = SETTINGS["fault.thresholds"].default[0]!;

type Fault = {
  id: string;
  type: string;
  status: string;
  outcome?: string | null;
  points: number;
  occurredAt: string;
  faultDeadline: string;
};
// Responses are read untyped on purpose: the scenario checks the outcome, not the schema.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = { ok: boolean; data: Record<string, any> };

let world: TimeWorld;
beforeAll(async () => {
  world = await startTimeWorld({ start: START, faultAnswers: true });
});
afterAll(async () => {
  await world.stop();
});

const data = async (res: Response) => {
  const body = (await res.json()) as Json;
  expect(body, `${res.url} ${res.status}`).toMatchObject({ ok: true });
  return body.data;
};
const faults = async () =>
  (await data(await world.get(`${world.urls.rules}/faults`))).faults as Fault[];
const faultById = async (id: string) => (await faults()).find((f) => f.id === id)!;
const summary = async () => data(await world.get(`${world.urls.rules}/faults/summary`));
const penalties = async () =>
  (await data(await world.get(`${world.urls.rules}/penalties`))).penalties;
const weeklyResults = async () =>
  (await data(await world.get(`${world.urls.rules}/weekly-penalties`))).weeks;
const eventsOf = (type: EventEnvelope["type"], faultId: string) =>
  world.ofType(type).filter((e) => (e.payload as { faultId: string }).faultId === faultId);
const webUrgentSent = () =>
  world.ofType("urgent.sent").filter((e) => (e.payload as { channel: string }).channel === "web");

/** Loses the camera for a minute and returns the fault that opens for it. */
async function loseCamera(): Promise<Fault> {
  const before = new Set((await faults()).map((f) => f.id));
  world.setCamera(false);
  await world.clock.advanceBy(SETTINGS["monitor.heartbeat_missing_seconds"].default * 2 * SEC);
  const opened = (await faults()).filter((f) => !before.has(f.id));
  expect(opened).toHaveLength(1);
  return opened[0]!;
}

/** One action on the fault's card: the typed reason and one screenshot of a device error. */
function answer(faultId: string, shownAt: Date) {
  const timeText = shownAt.toISOString();
  return world.post(`${world.urls.rules}/faults/${faultId}/answer`, {
    reasonText: "The camera driver crashed.",
    evidenceKind: "device_error",
    files: [
      {
        name: "camera-error.png",
        mimeType: "image/png",
        dataBase64: evidenceScreenshot({
          kind: "device_error",
          startAt: timeText,
          endAt: null,
          timeText,
          timeSource: "content",
          text: `Camera error ${timeText}`,
          contentMatches: true,
        }),
      },
    ],
  });
}

async function endMonitoring(sessionId: string) {
  await data(await world.post(`${world.urls.monitor}/sessions/${sessionId}/end`));
  world.setCamera(false);
  world.disarmMonitorJobs();
}

it("faults: a hard signal answered with evidence, and a penalty only after every fault is final", async () => {
  const { schedule, identity } = world.urls;
  let accepted: Fault;
  let silent: Fault;
  let late: Fault;

  await step("the user has a planned week and allows evidence to be read", async () => {
    await data(
      await world.post(`${identity}/consents`, {
        kind: "evidence",
        textVersion: CONSENT_TEXT_VERSIONS.evidence,
      }),
    );
    const { week } = await data(await world.post(`${schedule}/weeks`, { firstDay: FIRST_DAY }));
    await data(
      await world.post(`${schedule}/tasks`, {
        title: "Write the report",
        day: FIRST_DAY,
        kind: "desk",
        monitoringProfile: "camera",
      }),
    );
    await data(await world.post(`${schedule}/weeks/${week.id}/approve`));
    // Two silent-or-kept faults have to reach the first tier, or no penalty would show.
    expect(2 * WEIGHT).toBe(FIRST_TIER.points);
  });

  let sessionId = "";
  await step("a lost camera opens a fault in pending_reason with no points", async () => {
    sessionId = (await world.startMonitoring(null)).sessionId!;
    await world.clock.advanceBy(2 * MIN);
    expect(await faults()).toEqual([]);
    accepted = await loseCamera();
    expect(accepted).toMatchObject({
      type: "camera_off",
      status: "pending_reason",
      points: 0,
      faultDeadline: LOCAL_WEEK_CLOSE,
    });
    expect(eventsOf("fault.opened", accepted.id)).toHaveLength(1);
  });

  await step("a reason with valid evidence moves it to under_review", async () => {
    const { fault } = await data(await answer(accepted.id, new Date(accepted.occurredAt)));
    expect(fault).toMatchObject({ status: "under_review", points: 0 });
    expect(await faultById(accepted.id)).toMatchObject({ status: "under_review" });
    expect(eventsOf("fault.under_review", accepted.id)).toHaveLength(1);
    expect(await summary()).toMatchObject({ weekUnderReviewCount: 1, weekCountedPoints: 0 });
  });

  await step("the review by code accepts it: final, with its points cancelled", async () => {
    await world.clock.advanceBy(MIN);
    expect(await faultById(accepted.id)).toMatchObject({
      status: "final",
      outcome: "accepted",
      points: 0,
    });
    expect(eventsOf("fault.final", accepted.id)).toHaveLength(1);
    expect(await summary()).toMatchObject({ weekUnderReviewCount: 0, weekCountedPoints: 0 });
    // Nothing can be added to a final fault.
    const again = await answer(accepted.id, new Date(accepted.occurredAt));
    expect(again.status).toBe(422);
    expect(await again.json()).toMatchObject({ error: { code: "rules.fault_final" } });
  });

  await step("a second fault nobody answers is recorded with full points", async () => {
    world.setCamera(true);
    await world.clock.advanceBy(2 * MIN);
    const sentBefore = webUrgentSent().length;
    silent = await loseCamera();
    // The minimum gap between urgent messages can hold this one back: wait until it is delivered.
    const gap = SETTINGS["monitor.urgent_min_gap_minutes"].default * MIN;
    for (let waited = 0; waited < gap && webUrgentSent().length === sentBefore; waited += 5 * SEC)
      await world.clock.advanceBy(5 * SEC);
    expect(webUrgentSent()).toHaveLength(sentBefore + 1);
    const delivered = webUrgentSent().at(-1)!;
    expect(delivered.payload).toMatchObject({
      signalRef: world.ofType("fault.detected").at(-1)!.payload.signalRef,
    });
    // The silence limit counts from that delivery (ADR 0147).
    const silenceEnds =
      Date.parse(delivered.occurredAt) +
      SETTINGS["monitor.urgent_silent_fault_after_seconds"].default * SEC;
    await world.clock.advanceTo(new Date(silenceEnds - SEC).toISOString());
    expect(await faultById(silent.id)).toMatchObject({ status: "pending_reason", points: 0 });
    // The silent-fault job of `rules` ticks once a minute.
    await world.clock.advanceTo(new Date(silenceEnds + MIN).toISOString());
    expect(await faultById(silent.id)).toMatchObject({ status: "recorded", points: WEIGHT });
    await endMonitoring(sessionId);
  });

  await step("a third fault late on Sunday stays under_review past the week close", async () => {
    await world.clock.advanceTo("2026-12-13T15:55:00.000Z"); // Sunday 22:55 local
    sessionId = (await world.startMonitoring(null)).sessionId!;
    await world.clock.advanceBy(5 * MIN);
    late = await loseCamera();
    // It keeps its minimum answer time, which ends after the week has closed.
    const minimum = SETTINGS["fault.min_answer_hours"].default * HOUR;
    expect(late.faultDeadline).toBe(new Date(Date.parse(late.occurredAt) + minimum).toISOString());
    expect(Date.parse(late.faultDeadline)).toBeGreaterThan(Date.parse(WEEK_CLOSED_AT));
    // Valid evidence whose time does not overlap the fault: it cannot be accepted.
    const earlier = new Date(Date.parse(late.occurredAt) - 3 * HOUR);
    const { fault } = await data(await answer(late.id, earlier));
    expect(fault).toMatchObject({ status: "under_review", points: 0 });
    await endMonitoring(sessionId);
  });

  await step("the week closes while one fault is not final: no penalty yet", async () => {
    await world.clock.advanceTo(WEEK_CLOSED_AT);
    await world.clock.advanceBy(30 * MIN);
    expect(world.ofType("week.closed")).toHaveLength(1);
    expect(await faultById(silent.id)).toMatchObject({
      status: "final",
      outcome: "kept",
      points: WEIGHT,
    });
    expect(await faultById(late.id)).toMatchObject({ status: "under_review" });
    expect(await weeklyResults()).toEqual([]);
    expect(await penalties()).toEqual([]);
    expect(world.types()).not.toContain("penalty.issued");

    await world.clock.advanceTo(new Date(Date.parse(late.faultDeadline) - MIN).toISOString());
    expect(await faultById(late.id)).toMatchObject({ status: "under_review" });
    expect(await penalties()).toEqual([]);
  });

  await step("once every fault is final the week's penalty is issued, once", async () => {
    await world.clock.advanceTo(new Date(Date.parse(late.faultDeadline) + MIN).toISOString());
    expect(await faultById(late.id)).toMatchObject({
      status: "final",
      outcome: "kept",
      points: WEIGHT,
    });
    // The accepted fault does not count: the two kept ones make the first tier exactly.
    expect(await weeklyResults()).toEqual([
      expect.objectContaining({
        firstDay: FIRST_DAY,
        points: 2 * WEIGHT,
        issuedVnd: FIRST_TIER.amountVnd,
      }),
    ]);
    expect(await penalties()).toEqual([
      expect.objectContaining({
        source: "monitoring",
        amountVnd: FIRST_TIER.amountVnd,
        status: "due",
        weekFirstDay: FIRST_DAY,
      }),
    ]);
    const order = world.events.filter(
      (e) =>
        e.type === "penalty.issued" ||
        (e.type === "fault.final" && (e.payload as { faultId: string }).faultId === late.id),
    );
    expect(order.map((e) => e.type)).toEqual(["fault.final", "penalty.issued"]);

    await world.clock.advanceBy(2 * HOUR);
    expect(await penalties()).toHaveLength(1);
    expect(world.ofType("penalty.issued")).toHaveLength(1);
  });
});
