import { describe, expect, it } from "vitest";
import type { EventEnvelope } from "@my-wife/contracts";
import { loadConfig } from "@my-wife/config";
import { createApp } from "../src/app";
import { InMemoryFaultStore } from "../src/fault";

const USER = "11111111-1111-4111-8111-111111111111";
const REASON = "55555555-5555-4555-8555-555555555555";
const T0 = new Date("2026-11-26T03:00:00.000Z");
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.from("x")]);

async function build() {
  const faultStore = new InMemoryFaultStore();
  const app = createApp(loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" }), {
    faultStore,
    now: () => T0,
    evidenceSealKey: Buffer.alloc(32, 1),
    readEvidence: async () => ({
      kind: "call_log",
      startAt: T0.toISOString(),
      endAt: null,
      timeText: "03:00",
      timeSource: "content",
      text: "log 03:00",
      contentMatches: true,
    }),
  });
  const env = {
    id: "44444444-4444-4444-8444-444444444444",
    type: "fault.detected",
    userId: USER,
    occurredAt: T0.toISOString(),
    schemaVersion: 1,
    payload: {
      signalRef: "s1",
      type: "no_face",
      occurredAt: T0.toISOString(),
      reason: "none",
      reasonRef: null,
      reasonKind: null,
      overlapsOutage: false,
    },
  } as EventEnvelope;
  await app.inject({ method: "POST", url: "/events/fault-detected", payload: env });
  return { app, fault: faultStore.list(USER)[0]! };
}

describe("POST /faults/:id/answer", () => {
  it("moves the fault to under_review with a valid file", async () => {
    const { app, fault } = await build();
    const res = await app.inject({
      method: "POST",
      url: `/faults/${fault.id}/answer`,
      headers: { "x-user-id": USER },
      payload: {
        reasonRef: REASON,
        files: [{ name: "a.png", mimeType: "image/png", dataBase64: PNG.toString("base64") }],
      },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.fault).toMatchObject({ status: "under_review", points: 0 });
    expect(res.json().data.fault.honestReason).toBeUndefined();
  });

  it("refuses a non-image file with a code and leaves the fault", async () => {
    const { app, fault } = await build();
    const res = await app.inject({
      method: "POST",
      url: `/faults/${fault.id}/answer`,
      headers: { "x-user-id": USER },
      payload: {
        reasonRef: REASON,
        files: [{ name: "a.txt", mimeType: "text/plain", dataBase64: "aGk=" }],
      },
    });
    expect(res.statusCode).toBe(422);
    expect(res.json().error.code).toBe("rules.evidence_bad_format");
  });

  it("needs a user and a valid body", async () => {
    const { app, fault } = await build();
    const url = `/faults/${fault.id}/answer`;
    expect((await app.inject({ method: "POST", url, payload: {} })).statusCode).toBe(401);
    const bad = await app.inject({
      method: "POST",
      url,
      headers: { "x-user-id": USER },
      payload: { files: 1 },
    });
    expect(bad.statusCode).toBe(400);
  });
});
