/** A minimum urgent gap above the default is not applied; the user is told on saving (#1621). */
import { describe, expect, it, vi } from "vitest";
import { loadConfig } from "@my-wife/config";
import { SETTINGS, type EventEnvelope, type Locale } from "@my-wife/contracts";
import { createApp } from "../src/app";
import { consumeNotifyEvents, NOTIFY_SUBJECTS } from "../src/consumer";
import { InMemoryInbox } from "../src/dispatch/dispatcher";

const MAX = SETTINGS["monitor.urgent_min_gap_minutes"].default;
const KEY = "monitor.urgent_min_gap_minutes";

const updated = (changedKeys: string[], id = "e1"): EventEnvelope => ({
  id,
  type: "user.updated",
  occurredAt: "2026-12-21T03:00:00.000Z",
  userId: "u1",
  schemaVersion: 1,
  payload: { changedKeys },
});

function setup(gap: number | undefined, locale: Locale = "en") {
  const inbox = new InMemoryInbox();
  const app = createApp(loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" }), {
    inbox,
    userLocale: async () => locale,
    dispatchSettings: {
      get: async () => (gap === undefined ? {} : { urgentMinGapMinutes: gap }),
    },
  });
  const texts = async () => (await inbox.list("u1")).map((e) => e.thread?.text);
  return { app, texts };
}

describe("a minimum urgent gap above the default", () => {
  it.each([
    ["en", `30 minutes`, `${MAX} minutes`],
    ["vi", `30 phút`, `${MAX} phút`],
  ] as const)("is answered with the effective value (%s)", async (locale, asked, effective) => {
    const s = setup(30, locale);
    await s.app.onUserUpdated(updated([KEY]));
    const [text, ...rest] = await s.texts();
    expect(rest).toEqual([]);
    expect(text).toContain(asked);
    expect(text).toContain(effective);
  });

  it("is told once for a redelivered event, and again for a later save", async () => {
    const s = setup(30);
    await s.app.onUserUpdated(updated([KEY]));
    await s.app.onUserUpdated(updated([KEY]));
    expect(await s.texts()).toHaveLength(1);
    await s.app.onUserUpdated(updated([KEY], "e2"));
    expect(await s.texts()).toHaveLength(2);
  });

  it.each([
    ["the default", MAX, [KEY]],
    ["a shorter gap", 1, [KEY]],
    ["no value", undefined, [KEY]],
    ["another setting", 30, ["calendar.time_zone"]],
  ] as const)("says nothing for %s", async (_name, gap, keys) => {
    const s = setup(gap);
    await s.app.onUserUpdated(updated([...keys]));
    expect(await s.texts()).toEqual([]);
  });

  it("is consumed from the stream", async () => {
    expect(NOTIFY_SUBJECTS).toContain("user.updated");
    const onUserUpdated = vi.fn(async () => {});
    const ack = vi.fn();
    const messages = (async function* () {
      yield { string: () => JSON.stringify(updated([KEY])), ack, nak: vi.fn(), term: vi.fn() };
    })();
    await consumeNotifyEvents(
      messages,
      {
        onAsk: vi.fn(),
        onAnomalyResolved: vi.fn(),
        onScheduleNotice: vi.fn(),
        onUserUpdated,
        onPenaltyIssued: vi.fn(),
      },
      { warn: vi.fn(), error: vi.fn() },
    );
    expect(onUserUpdated).toHaveBeenCalledOnce();
    expect(ack).toHaveBeenCalledOnce();
  });
});
