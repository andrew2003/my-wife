import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { SETTINGS, type EventEnvelope } from "@my-wife/contracts";
import { CONSENT_TEXT_VERSIONS } from "../../../services/identity/src/consents";
import { startAll, type Runner } from "../src/runner";

/**
 * The runner's own wiring of rules: no evidence reader, seal key or week calendar is passed in.
 * The user keeps the default zone, Asia/Ho_Chi_Minh.
 */
const USER = "0190a0a0-0000-7000-8000-0000000000f7";
const FIRST_DAY = "2026-12-07";
const START = "2026-12-07T02:00:00.000Z"; // Monday 09:00 local
const SUNDAY_LATE = "2026-12-13T16:00:00.000Z"; // Sunday 23:00 local
const LOCAL_WEEK_CLOSE = "2026-12-13T17:00:00.000Z";
/** `schedule` announces `week.closed` at the end of the UTC days of the week. */
const WEEK_CLOSED_AT = "2026-12-14T00:00:00.000Z";
const HOUR = 3_600_000;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const WEIGHT = SETTINGS["fault.weight.camera_off"].default;
const FIRST_TIER = SETTINGS["fault.thresholds"].default[0]!;

type Fault = {
  id: string;
  status: string;
  points: number;
  occurredAt: string;
  faultDeadline: string;
};
// Responses are read untyped on purpose: the test checks outcomes, not schemas.
type Data = Record<string, any>;

let runner: Runner;
let clock = new Date(START);
const now = () => clock;
const events: EventEnvelope[] = [];
const delivered: string[] = [];
const filesRead: Buffer[] = [];

beforeAll(async () => {
  const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
  runner = await startAll(config, {
    ephemeralPorts: true,
    // Stands for the user's vision model: it reports the facts written after the PNG signature.
    ai: {
      now,
      evidenceModel: {
        read: async ({ file }) => {
          // A copy: ai wipes its buffer after the read.
          filesRead.push(Buffer.from(file));
          return JSON.parse(file.subarray(PNG_SIGNATURE.length).toString("utf8"));
        },
      },
    },
    schedule: { now },
    rules: { now, publish: (e) => void events.push(e) },
    onDelivered: (service, e) => void delivered.push(`${service}:${e.type}`),
  });
});
afterAll(async () => {
  await runner?.stop();
});

async function call(url: string, body?: unknown): Promise<Data> {
  const res = await fetch(url, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      "x-user-id": USER,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = (await res.json()) as { ok: boolean; data: Data };
  expect(json, `${url} ${res.status}`).toMatchObject({ ok: true });
  return json.data;
}
const post = async (url: string) => {
  const res = await fetch(url, { method: "POST" });
  expect(res.status, url).toBe(200);
};
const faults = async () => (await call(`${runner.urls.rules}/faults`)).faults as Fault[];
const penalties = async () => (await call(`${runner.urls.rules}/penalties`)).penalties;
const runRulesJobAt = async (at: string | number) => {
  clock = new Date(at);
  await runner.runTrialJob(clock);
};

async function cameraLost(n: number): Promise<Fault> {
  const before = new Set((await faults()).map((f) => f.id));
  await runner.publish({
    id: `55555555-5555-4555-8555-55555555550${n}`,
    type: "fault.detected",
    userId: USER,
    occurredAt: clock.toISOString(),
    schemaVersion: 1,
    payload: {
      signalRef: `signal-${n}`,
      type: "camera_off",
      occurredAt: clock.toISOString(),
      reason: "none",
      reasonRef: null,
      reasonKind: null,
      overlapsOutage: false,
    },
  } as EventEnvelope);
  // The question reaches the user as the ticket opens.
  await runner.publish({
    id: `55555555-5555-4555-8555-55555555551${n}`,
    type: "urgent.sent",
    userId: USER,
    occurredAt: clock.toISOString(),
    schemaVersion: 1,
    payload: { ticketId: `ticket-${n}`, signalRef: `signal-${n}`, channel: "web" },
  } as EventEnvelope);
  const opened = (await faults()).filter((f) => !before.has(f.id));
  expect(opened).toHaveLength(1);
  return opened[0]!;
}

describe("rules wiring in the dev runner", () => {
  it("reads an evidence file and issues the weekly penalty once every fault is final", async () => {
    const { identity, schedule, rules } = runner.urls;
    await call(`${identity}/consents`, {
      kind: "evidence",
      textVersion: CONSENT_TEXT_VERSIONS.evidence,
    });
    const { week } = await call(`${schedule}/weeks`, { firstDay: FIRST_DAY });
    await call(`${schedule}/tasks`, {
      title: "Write the report",
      day: FIRST_DAY,
      kind: "desk",
      monitoringProfile: "camera",
    });
    await call(`${schedule}/weeks/${week.id}/approve`, {});

    // Two kept faults reach the first tier.
    expect(2 * WEIGHT).toBe(FIRST_TIER.points);
    const silent = await cameraLost(1);
    // The deadline is the user's week close, not the UTC one.
    expect(silent.faultDeadline).toBe(LOCAL_WEEK_CLOSE);

    clock = new Date(SUNDAY_LATE);
    const answered = await cameraLost(2);
    const shown = new Date(Date.parse(answered.occurredAt) - 3 * HOUR).toISOString();
    const file = Buffer.concat([
      PNG_SIGNATURE,
      Buffer.from(
        JSON.stringify({
          kind: "device_error",
          startAt: shown,
          endAt: null,
          timeText: shown,
          timeSource: "content",
          text: `Camera error ${shown}`,
          contentMatches: true,
        }),
      ),
    ]);
    // Its time does not overlap the fault, so it stays under review until the deadline.
    const { fault } = await call(`${rules}/faults/${answered.id}/answer`, {
      reasonText: "The camera driver crashed.",
      evidenceKind: "device_error",
      files: [{ name: "error.png", mimeType: "image/png", dataBase64: file.toString("base64") }],
    });
    expect(fault).toMatchObject({ status: "under_review" });
    expect(filesRead).toHaveLength(1);
    expect(filesRead[0]!.equals(file)).toBe(true);

    clock = new Date(WEEK_CLOSED_AT);
    await post(`${schedule}/jobs/week-boundary`);
    expect(delivered).toContain("rules:week.closed");
    await runRulesJobAt(WEEK_CLOSED_AT);
    expect((await faults()).find((f) => f.id === answered.id)).toMatchObject({
      status: "under_review",
    });
    expect(await penalties()).toEqual([]);

    await runRulesJobAt(Date.parse(answered.faultDeadline) + 60_000);
    expect((await faults()).map((f) => f.status)).toEqual(["final", "final"]);
    expect(await penalties()).toEqual([
      expect.objectContaining({
        source: "monitoring",
        amountVnd: FIRST_TIER.amountVnd,
        weekFirstDay: FIRST_DAY,
      }),
    ]);
    expect(events.filter((e) => e.type === "penalty.issued")).toHaveLength(1);
  });
});
