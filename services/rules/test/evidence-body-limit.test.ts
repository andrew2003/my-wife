/** The largest answer the settings allow must pass the transport limit of the answer route (#1821). */
import { describe, expect, it } from "vitest";
import { validateSettingValue, type EventEnvelope } from "@my-wife/contracts";
import { loadConfig } from "@my-wife/config";
import { createApp } from "../src/app";
import { EVIDENCE_MAX_FILES } from "../src/evidence";
import { InMemoryFaultStore } from "../src/fault";

const MIB = 1024 * 1024;
const USER = "11111111-1111-4111-8111-111111111111";
const T0 = new Date("2026-11-26T03:00:00.000Z");

/** The largest value `evidence.max_file_mb` accepts. */
let largestMb = 1;
while (validateSettingValue("evidence.max_file_mb", largestMb + 1).success) largestMb += 1;

describe("largest evidence answer", () => {
  it("is accepted: every file at the largest size the setting allows", async () => {
    const faultStore = new InMemoryFaultStore();
    const app = createApp(loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" }), {
      faultStore,
      now: () => T0,
      evidenceSealKey: Buffer.alloc(32, 1),
      readEvidenceSettings: async () => ({ maxFileMb: largestMb, retentionDays: 30 }),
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
    const fault = faultStore.list(USER)[0]!;

    const file = Buffer.alloc(largestMb * MIB);
    file.set([0x89, 0x50, 0x4e, 0x47]);
    const dataBase64 = file.toString("base64");
    const res = await app.inject({
      method: "POST",
      url: `/faults/${fault.id}/answer`,
      headers: { "x-user-id": USER },
      payload: {
        // The longest text, in the characters JSON makes longest.
        reasonText: "\u0001".repeat(2000),
        evidenceKind: "call_log",
        files: Array.from({ length: EVIDENCE_MAX_FILES }, () => ({
          name: `${"a".repeat(251)}.png`,
          mimeType: "image/png",
          dataBase64,
        })),
      },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.fault.evidenceCount).toBe(EVIDENCE_MAX_FILES);
  });
});
