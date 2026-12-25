import { SETTINGS, validateSettingValue } from "@my-wife/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app";
import { createDrizzleStores } from "../src/drizzle-stores";
import { InMemoryEvidenceStore } from "../src/evidence";
import { InMemoryFaultStore } from "../src/fault";
import { createProductionDeps } from "../src/production";
import { config, detected, iso, T0 } from "./fault-fixtures";

const USER = "11111111-1111-4111-8111-111111111111";
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.from("x")]);
const FACTS = {
  kind: "device_error",
  startAt: iso(0),
  endAt: null,
  timeText: "03:00",
  timeSource: "content",
  text: "Camera error 03:00",
  contentMatches: true,
};

type Call = { url: string; init?: RequestInit };
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** The deployed wiring with in-memory fault and evidence stores; only HTTP is faked. */
async function deployed(
  ai: () => Response | Promise<Response>,
  settings: () => Response = () => json(200, { ok: true, data: { values: {} } }),
  now: () => Date = () => T0,
) {
  const calls: Call[] = [];
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    if (String(url).startsWith("http://ai:4007/")) return ai();
    return settings();
  });
  const faultStore = new InMemoryFaultStore();
  const evidenceStore = new InMemoryEvidenceStore();
  const production = createProductionDeps({
    config: { ...config, secretsMasterKey: Buffer.alloc(32, 1).toString("base64") },
    env: { AI_URL: "http://ai:4007", IDENTITY_URL: "http://identity:4001" },
    nats: { isClosed: () => false, publish: () => {} } as never,
    stores: createDrizzleStores({} as never),
  });
  const app = createApp(config, {
    faultStore,
    evidenceStore,
    evidenceSealKey: production.evidenceSealKey,
    readEvidence: production.readEvidence,
    readEvidenceSettings: production.readEvidenceSettings,
    now,
  });
  await app.inject({
    method: "POST",
    url: "/events/fault-detected",
    payload: detected(USER, "s1"),
  });
  const fault = faultStore.list(USER)[0]!;
  const upload = (file: Buffer = PNG) =>
    app.inject({
      method: "POST",
      url: `/faults/${fault.id}/answer`,
      headers: { "x-user-id": USER },
      payload: {
        reasonText: "the camera broke",
        evidenceKind: "device_error",
        files: [{ name: "a.png", mimeType: "image/png", dataBase64: file.toString("base64") }],
      },
    });
  const status = () => faultStore.list(USER)[0]!.status;
  return { app, calls, upload, status, evidenceStore, fault };
}

const aiCalls = (calls: Call[]) => calls.filter((c) => c.url.startsWith("http://ai:4007/"));

const read = () => json(200, { ok: true, data: { proposal: true, facts: FACTS } });

describe("evidence reading in the deployed service", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("reads an uploaded file through ai and takes the fault under review", async () => {
    const t = await deployed(() => json(200, { ok: true, data: { proposal: true, facts: FACTS } }));
    const res = await t.upload();
    expect(res.json()).toMatchObject({ ok: true });
    expect(t.status()).toBe("under_review");
    expect(t.evidenceStore.listByFault(USER, t.fault.id)).toHaveLength(1);
    const [call] = aiCalls(t.calls);
    expect(call!.url).toBe("http://ai:4007/evidence/read");
    expect((call!.init!.headers as Record<string, string>)["x-user-id"]).toBe(USER);
    expect(JSON.parse(String(call!.init!.body))).toEqual({
      faultId: expect.any(String),
      faultType: "camera_off",
      mimeType: "image/png",
      fileBase64: PNG.toString("base64"),
    });
  });

  // Only a file that was read and shows no usable time is called unreadable.
  const failed = "rules.evidence_reading_failed";
  const unreadable = "rules.evidence_no_datetime";
  const refusal = (status: number, error: string) => () => json(status, { ok: false, error });
  const answered = (data: unknown) => () => json(200, { ok: true, data });
  const tooLarge = "rules.evidence_too_large";
  it.each([
    // The transport limit of `ai` still answers for itself.
    ["a file over what ai takes", refusal(413, "file_too_large"), tooLarge],
    ["ai busy", refusal(503, "busy"), failed],
    ["consent not checked", refusal(403, "consent_unchecked"), failed],
    ["provider failure", refusal(502, "reading_failed"), failed],
    ["provider timeout", refusal(504, "reading_timeout"), "rules.evidence_read_timeout"],
    ["token cap", refusal(429, "token_cap"), "rules.evidence_token_cap"],
    ["no usable key", refusal(409, "key_unusable"), "rules.evidence_no_key"],
    ["ai error", () => new Response("oops", { status: 500 }), failed],
    ["ai unreachable", () => Promise.reject(new Error("ECONNREFUSED")), failed],
    ["malformed answer", answered({ facts: { kind: "nonsense" } }), failed],
    ["unreadable file", answered({ proposal: true, facts: null }), unreadable],
    [
      "time not in the text",
      answered({ proposal: true, facts: { ...FACTS, text: "no time" } }),
      unreadable,
    ],
  ])("says why the file is refused and leaves the fault on %s", async (_name, ai, code) => {
    const t = await deployed(ai);
    const res = await t.upload();
    expect(res.statusCode).toBe(422);
    expect(res.json().error.code).toBe(code);
    expect(res.json().error.message).not.toBe(code);
    expect(t.status()).toBe("pending_reason");
    expect(t.evidenceStore.all()).toHaveLength(0);
    // The call spends the user's tokens, so it is not repeated.
    expect(aiCalls(t.calls)).toHaveLength(1);
  });

  // A missing and an outdated consent look the same from here: identity grants neither.
  it("points to the consent when ai may not read the file without it", async () => {
    const t = await deployed(() => json(403, { ok: false, error: "consent_required" }));
    const res = await t.upload();
    expect(res.statusCode).toBe(422);
    expect(res.json().error.code).toBe("rules.evidence_consent_required");
    expect(t.status()).toBe("pending_reason");
    expect(t.evidenceStore.all()).toHaveLength(0);
    expect(aiCalls(t.calls)).toHaveLength(1);
  });

  it.each([
    ["at the deadline", 0],
    ["after the deadline", 60_000],
  ])("sends no file %s, also before the fault is made final", async (_name, late) => {
    const clock = { now: T0 };
    const t = await deployed(read, undefined, () => clock.now);
    clock.now = new Date(Date.parse(t.fault.faultDeadline) + late);
    const res = await t.upload();
    expect(res.statusCode).toBe(422);
    expect(res.json().error.code).toBe("rules.fault_final");
    expect(aiCalls(t.calls)).toHaveLength(0);
    expect(t.evidenceStore.all()).toHaveLength(0);
  });
});

describe("configured evidence settings in the deployed service", () => {
  afterEach(() => vi.unstubAllGlobals());

  const MB = 1024 * 1024;
  const DAY_MS = 24 * 3_600_000;
  const values = (v: Record<string, unknown>) => () => json(200, { ok: true, data: { values: v } });
  const pngOf = (bytes: number) => Buffer.concat([PNG, Buffer.alloc(bytes - PNG.length)]);
  it.each([
    { name: "a lowered limit", value: 1, allowed: true },
    { name: "the most ai reads", value: 10, allowed: true },
    { name: "one over it", value: 11, allowed: false },
    { name: "far over it", value: 36, allowed: false },
  ])("evidence.max_file_mb may be set to $name: $allowed", ({ value, allowed }) => {
    expect(validateSettingValue("evidence.max_file_mb", value).success).toBe(allowed);
  });
  const keepDays = SETTINGS["evidence.retention_days"].default;

  it.each([
    { name: "a lowered limit refuses", limit: 1, bytes: MB + 1, status: 422 },
    { name: "a lowered limit accepts up to it", limit: 1, bytes: MB, status: 200 },
    { name: "the largest limit accepts up to it", limit: 10, bytes: 10 * MB, status: 200 },
    // `ai` reads no more than 10 MiB, so a larger value stored earlier is not in force (ADR 0163).
    {
      name: "a value over what ai reads is not applied",
      limit: 12,
      bytes: 10 * MB + 1,
      status: 422,
    },
  ])("evidence.max_file_mb: $name", async ({ limit, bytes, status }) => {
    const t = await deployed(read, values({ "evidence.max_file_mb": limit }));
    const res = await t.upload(pngOf(bytes));
    expect(res.statusCode).toBe(status);
    if (status === 422) expect(res.json().error.code).toBe("rules.evidence_too_large");
    const call = t.calls.find((c) => c.url === "http://identity:4001/settings");
    expect((call!.init!.headers as Record<string, string>)["x-user-id"]).toBe(USER);
  });

  it.each([
    { name: "shorter than the default", days: 2 },
    { name: "longer than the default", days: keepDays + 15 },
  ])("evidence.retention_days: $name", async ({ days }) => {
    const t = await deployed(read, values({ "evidence.retention_days": days }));
    await t.upload();
    const finalAt = new Date(T0.getTime() + 7 * DAY_MS);
    await t.app.runFaultJob!(finalAt);
    expect(t.status()).toBe("final");
    await t.app.runEvidencePurge!(new Date(finalAt.getTime() + days * DAY_MS - 1));
    expect(t.evidenceStore.all()).toHaveLength(1);
    await t.app.runEvidencePurge!(new Date(finalAt.getTime() + days * DAY_MS));
    expect(t.evidenceStore.all()).toHaveLength(0);
  });

  it("deletes nothing while the settings cannot be read", async () => {
    let down = false;
    const t = await deployed(read, () =>
      down ? json(500, { ok: false }) : json(200, { ok: true, data: { values: {} } }),
    );
    await t.upload();
    const finalAt = new Date(T0.getTime() + 7 * DAY_MS);
    await t.app.runFaultJob!(finalAt);
    down = true;
    await expect(
      t.app.runEvidencePurge!(new Date(finalAt.getTime() + keepDays * DAY_MS)),
    ).rejects.toThrow("identity settings unavailable");
    expect(t.evidenceStore.all()).toHaveLength(1);
  });
});
