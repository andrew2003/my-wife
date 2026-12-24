/** A photo ai refuses for a reason of the user is reported to schedule, never released (#1647). */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PhotoHandoff } from "../src/channels/channel-service";
import { renderMessage } from "../src/i18n";
import {
  createWakePhotoHandler,
  createWakeRestClients,
  type ScheduleWakePort,
} from "../src/wake/wake-photo";

const CID = "7b0f6f58-0c52-4a3c-9a43-2a0f4b1b9a11";
const SENT = "2026-11-23T23:02:00.000Z";
const LATER = "2026-11-23T23:20:00.000Z";
const URLS = { schedule: "http://schedule.test", ai: "http://ai.test" };

const photo = (sentAt = SENT): PhotoHandoff => ({
  channel: "telegram",
  externalId: "chat-1",
  userId: "u1",
  bytes: new Uint8Array([1, 2, 3]),
  challengeId: CID,
  sentAt,
});

const respond = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** The deployed clients against a fake ai and schedule. */
function setup(aiStatus: number, aiBody: object) {
  const calls: [string, unknown][] = [];
  const state = { refusalStatus: 200 };
  vi.stubGlobal("fetch", async (url: string, init: { body: string }) => {
    const path = String(url).replace(/^http:\/\/(schedule|ai)\.test/, "");
    const body = JSON.parse(init.body) as Record<string, unknown>;
    if (path.startsWith("/wake/challenges/")) {
      calls.push(["ai", null]);
      return respond(aiStatus, aiBody);
    }
    calls.push([path, path === "/wake/photos" ? body["sentAt"] : body]);
    if (path === "/wake/photos/refused" && state.refusalStatus !== 200) {
      return respond(state.refusalStatus, { ok: false, error: "down" });
    }
    return respond(200, {
      ok: true,
      data: { accepted: true, challengeKey: "k", released: true, recorded: true },
    });
  });
  const handler = createWakePhotoHandler(createWakeRestClients(URLS));
  const paths = () => calls.map(([path]) => path);
  return { calls, paths, state, handler };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("what notify tells schedule and the user when ai refuses a photo", () => {
  // ai status, ai body, reason reported to schedule, message to the user
  const rows: [number, object, string | null, string][] = [
    [403, { error: "consent_required" }, "consent_required", "routine.wake_photo_consent_off"],
    [409, { error: "key_unusable" }, "key_unusable", "routine.wake_photo_key_unusable"],
    // Delivered after ai closed the challenge: nothing to resend, and schedule excuses it.
    [410, { error: "expired" }, "limit_reached", "routine.wake_photo_expired"],
    [
      409,
      { error: "already_graded", grade: "unclear" },
      "limit_reached",
      "routine.wake_photo_limit",
    ],
    // A graded photo is for its grade to settle: reporting a limit would excuse a failed one.
    [409, { error: "already_graded", grade: "fail" }, null, "routine.wake_photo_already_checked"],
    [409, { error: "already_graded", grade: "pass" }, null, "routine.wake_photo_already_checked"],
    [409, { error: "already_graded" }, null, "routine.wake_photo_already_checked"],
  ];

  it.each(rows)("%s %j", async (status, body, reason, key) => {
    const t = setup(status, { ok: false, ...body });
    await expect(t.handler(photo())).resolves.toEqual({ key, params: {} });
    expect(t.calls.filter(([path]) => path === "/wake/photos/failed")).toEqual([]);
    expect(t.calls.filter(([path]) => path === "/wake/photos/refused")).toEqual(
      reason ? [["/wake/photos/refused", { challengeId: CID, reason }]] : [],
    );
    for (const locale of ["en", "vi"] as const) {
      expect(renderMessage({ key, params: {} }, locale)).not.toBe(key);
    }
  });

  it("leaves the unclear limit for schedule to state, so it is said once", async () => {
    const t = setup(200, { ok: true, data: { grade: "unclear", next: "button_check_in" } });
    await expect(t.handler(photo())).resolves.toBeUndefined();
    expect(t.paths()).toEqual(["/wake/photos", "ai"]);
  });
});

describe("schedule cannot be told about a refusal", () => {
  const refusal = { error: "consent_required", ok: false };
  const report = { challengeId: CID, reason: "consent_required" };

  it("tells the user at once and reports again later", async () => {
    vi.useFakeTimers();
    const t = setup(403, refusal);
    t.state.refusalStatus = 503;
    const outcome = t.handler(photo());
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(outcome).resolves.toMatchObject({ key: "routine.wake_photo_consent_off" });
    t.calls.length = 0;
    t.state.refusalStatus = 200;
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(t.calls).toEqual([["/wake/photos/refused", report]]);
  });

  it("reports it before the next photo, and takes none until then", async () => {
    vi.useFakeTimers();
    const t = setup(403, refusal);
    t.state.refusalStatus = 503;
    const first = t.handler(photo());
    await vi.advanceTimersByTimeAsync(2_000);
    await first;
    t.calls.length = 0;
    const blocked = expect(t.handler(photo(LATER))).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(2_000);
    await blocked;
    expect(t.paths()).not.toContain("/wake/photos");
    t.calls.length = 0;
    t.state.refusalStatus = 200;
    await t.handler(photo(LATER));
    expect(t.paths().slice(0, 2)).toEqual(["/wake/photos/refused", "/wake/photos"]);
  });

  it("gives up on a final answer", async () => {
    vi.useFakeTimers();
    const t = setup(403, refusal);
    t.state.refusalStatus = 404;
    await t.handler(photo());
    t.calls.length = 0;
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(t.calls).toEqual([]);
  });
});

it("needs a way to report a refusal", () => {
  const port: Pick<ScheduleWakePort, "reportRefusal"> = createWakeRestClients(URLS).schedule;
  expect(typeof port.reportRefusal).toBe("function");
});
