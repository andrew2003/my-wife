/** A wake photo is released only when our side lost it (#1453). */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PhotoHandoff } from "../src/channels/channel-service";
import { renderMessage } from "../src/i18n";
import {
  AiRefusedError,
  createWakePhotoHandler,
  createWakeRestClients,
  UserToldError,
  type AiWakePort,
  type ScheduleWakePort,
} from "../src/wake/wake-photo";

const CID = "7b0f6f58-0c52-4a3c-9a43-2a0f4b1b9a11";
const SENT = "2026-11-23T23:02:00.000Z";
const URLS = { schedule: "http://schedule.test", ai: "http://ai.test" };

const photo = (overrides: Partial<PhotoHandoff> = {}): PhotoHandoff => ({
  channel: "telegram",
  externalId: "chat-1",
  userId: "u1",
  bytes: new Uint8Array([1, 2, 3]),
  challengeId: CID,
  sentAt: SENT,
  ...overrides,
});

function ports(over: { schedule?: Partial<ScheduleWakePort>; ai?: Partial<AiWakePort> } = {}) {
  const failures: unknown[][] = [];
  const schedule: ScheduleWakePort = {
    reportPhoto: async () => ({ accepted: true, challengeKey: "k" }),
    reportFailure: async (...args) => {
      failures.push(args);
      return { released: true };
    },
    reportRefusal: async () => undefined,
    ...over.schedule,
  };
  const ai: AiWakePort = { gradePhoto: async () => undefined, ...over.ai };
  return { schedule, ai, failures };
}

const respond = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("ai refuses the photo because of the user", () => {
  it.each([
    ["consent_required", "routine.wake_photo_consent_off"],
    ["limit_reached", "routine.wake_photo_limit"],
  ] as const)("%s: no release, and the user is told", async (reason, key) => {
    const p = ports({
      ai: {
        gradePhoto: async () => {
          throw new AiRefusedError(reason);
        },
      },
    });
    const taken = photo();
    await expect(createWakePhotoHandler(p)(taken)).resolves.toEqual({ key, params: {} });
    expect(p.failures).toEqual([]);
    expect([...taken.bytes]).toEqual([0, 0, 0]);
    for (const locale of ["en", "vi"] as const) {
      expect(renderMessage({ key, params: {} }, locale)).not.toBe(key);
    }
  });

  it("leaves the nudge limit for schedule to state with the grade", async () => {
    const p = ports({ ai: { gradePhoto: async () => "button_check_in" } });
    await expect(createWakePhotoHandler(p)(photo())).resolves.toBeUndefined();
    expect(p.failures).toEqual([]);
  });

  it.each(["done", "retake"] as const)("says nothing of its own on %s", async (next) => {
    const p = ports({ ai: { gradePhoto: async () => next } });
    await expect(createWakePhotoHandler(p)(photo())).resolves.toBeUndefined();
  });

  it.each([
    [403, "consent_required", "consent_required"],
    [409, "already_graded", "limit_reached"],
    [409, "key_unusable", "key_unusable"],
  ])("reads %s %s from ai as a refusal", async (status, error, reason) => {
    // ai names the grade of a closed challenge; `unclear` is its retry limit.
    vi.stubGlobal("fetch", async () => respond(status, { ok: false, error, grade: "unclear" }));
    await expect(
      createWakeRestClients(URLS).ai.gradePhoto("u1", {
        challengeId: CID,
        challengeKey: "k",
        imageBase64: "AQ==",
      }),
    ).rejects.toMatchObject({ reason });
  });

  it.each([
    [403, "forbidden"],
    [404, "not_found"],
    [410, "expired"],
    [502, "grading_failed"],
    [503, "consent_unavailable"],
  ])("reads %s %s from ai as our failure", async (status, error) => {
    vi.stubGlobal("fetch", async () => respond(status, { ok: false, error }));
    const outcome = createWakeRestClients(URLS).ai.gradePhoto("u1", {
      challengeId: CID,
      challengeKey: "k",
      imageBase64: "AQ==",
    });
    await expect(outcome).rejects.not.toBeInstanceOf(AiRefusedError);
  });
});

describe("a release never overtakes a grade", () => {
  it("waits for ai longer than ai may take to grade", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    vi.stubGlobal("fetch", async () => respond(200, { ok: true, data: { next: "done" } }));
    await createWakeRestClients(URLS).ai.gradePhoto("u1", {
      challengeId: CID,
      challengeKey: "k",
      imageBase64: "AQ==",
    });
    // ai: a consent check of up to 5 s, then a grading of up to 8 s.
    expect(timeout.mock.calls[0]![0]).toBeGreaterThanOrEqual(30_000);
  });
});

describe("the download or the handoff to schedule fails", () => {
  const down = async () => {
    throw new Error("schedule is down");
  };

  it("marks the error as answered when schedule asked for the resend itself", async () => {
    const p = ports({ schedule: { reportPhoto: down } });
    await expect(createWakePhotoHandler(p)(photo())).rejects.toBeInstanceOf(UserToldError);
  });

  it("leaves the resend request to the caller when schedule could not be told", async () => {
    vi.useFakeTimers();
    const p = ports({ schedule: { reportPhoto: down, reportFailure: down } });
    const outcome = createWakePhotoHandler(p)(photo());
    await expect(outcome).rejects.toThrow("schedule is down");
    await expect(outcome).rejects.not.toBeInstanceOf(UserToldError);
  });

  it("keeps telling schedule the send time of the lost photo", async () => {
    vi.useFakeTimers();
    let up = false;
    const told: unknown[][] = [];
    const p = ports({
      schedule: {
        reportPhoto: down,
        reportFailure: async (...args) => {
          if (!up) throw new Error("schedule is down");
          told.push(args);
          return { released: true };
        },
      },
    });
    await expect(createWakePhotoHandler(p)(photo())).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(5_000);
    up = true;
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(told).toEqual([["u1", CID, SENT]]);
  });

  it("tells schedule about the lost photo before the next one", async () => {
    vi.useFakeTimers();
    let up = false;
    const calls: string[] = [];
    const p = ports({
      schedule: {
        reportPhoto: async (_u, _c, sentAt) => {
          if (!up) throw new Error("schedule is down");
          calls.push(`photo:${sentAt}`);
          return { accepted: true, challengeKey: "k" };
        },
        reportFailure: async (_u, _c, sentAt) => {
          if (!up) throw new Error("schedule is down");
          calls.push(`lost:${sentAt}`);
          return { released: true };
        },
      },
    });
    const handler = createWakePhotoHandler(p);
    await expect(handler(photo())).rejects.toThrow();
    up = true;
    const later = "2026-11-23T23:20:00.000Z";
    await handler(photo({ sentAt: later }));
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(calls).toEqual([`lost:${SENT}`, `photo:${later}`]);
  });

  it("does not fail a photo of an already graded challenge", async () => {
    vi.stubGlobal("fetch", async () =>
      respond(409, { ok: false, error: "schedule.challenge_graded" }),
    );
    const rest = createWakeRestClients(URLS);
    await expect(rest.schedule.reportPhoto("u1", CID, SENT)).resolves.toBeNull();
  });
});

describe("lost and newer photos of one challenge", () => {
  const LATER = "2026-11-23T23:20:00.000Z";
  const settle = () => vi.advanceTimersByTimeAsync(0);

  /** schedule as it behaves: a release takes back whatever photo it holds as received. */
  interface FakeSchedule {
    up: boolean;
    received: string | null;
    calls: string[];
    hold?: Promise<void>;
    port: ScheduleWakePort;
  }

  /** schedule as it behaves: a release takes back whatever photo it holds as received. */
  function fakeSchedule(): FakeSchedule {
    const s: FakeSchedule = {
      up: true,
      received: null,
      calls: [],
      port: {
        reportPhoto: async (_u, _c, sentAt) => {
          if (!s.up) throw new Error("schedule is down");
          s.calls.push(`photo:${sentAt}`);
          const accepted = s.received === null;
          if (accepted) s.received = sentAt;
          return { accepted, challengeKey: "k" };
        },
        reportFailure: async (_u, _c, sentAt) => {
          if (!s.up) throw new Error("schedule is down");
          await s.hold;
          s.calls.push(`lost:${sentAt}`);
          s.received = null;
          return { released: true };
        },
        reportRefusal: async () => undefined,
      },
    };
    return s;
  }

  it("takes no newer photo while schedule does not know of the lost one", async () => {
    vi.useFakeTimers();
    const s = fakeSchedule();
    const graded: string[] = [];
    let failures = 0;
    const handler = createWakePhotoHandler(
      ports({
        schedule: {
          reportPhoto: s.port.reportPhoto,
          reportFailure: async (...args) => {
            if (failures++ < 2) throw new Error("schedule is down");
            return s.port.reportFailure(...args);
          },
        },
        ai: {
          gradePhoto: async () => {
            graded.push("graded");
            if (graded.length === 1) throw new Error("ai is down");
          },
        },
      }),
    );
    await expect(handler(photo())).rejects.toThrow("ai is down");
    await expect(handler(photo({ sentAt: LATER }))).rejects.not.toBeInstanceOf(UserToldError);
    expect(s.calls).toEqual([`photo:${SENT}`]);
    await handler(photo({ sentAt: LATER }));
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(s.calls).toEqual([`photo:${SENT}`, `lost:${SENT}`, `photo:${LATER}`]);
    expect(s.received).toBe(LATER);
  });

  it("holds a photo back while the lost one is being reported", async () => {
    vi.useFakeTimers();
    const s = fakeSchedule();
    s.up = false;
    const handler = createWakePhotoHandler(ports({ schedule: s.port }));
    await expect(handler(photo())).rejects.toThrow();
    let answer = () => {};
    s.hold = new Promise<void>((resolve) => (answer = resolve));
    s.up = true;
    await vi.advanceTimersByTimeAsync(5_000);
    const newer = handler(photo({ sentAt: LATER }));
    await settle();
    expect(s.calls).toEqual([]);
    answer();
    await newer;
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(s.calls).toEqual([`lost:${SENT}`, `photo:${LATER}`]);
    expect(s.received).toBe(LATER);
  });

  it("reports the earliest send time when a second photo is lost too", async () => {
    vi.useFakeTimers();
    const s = fakeSchedule();
    s.up = false;
    const handler = createWakePhotoHandler(ports({ schedule: s.port }));
    await expect(handler(photo())).rejects.toThrow();
    await expect(handler(photo({ sentAt: LATER }))).rejects.toThrow();
    s.up = true;
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(s.calls).toEqual([`lost:${SENT}`]);
  });
});
