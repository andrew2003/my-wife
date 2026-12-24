/** The reply to a check-in button never holds the routine queue (#1720, #1716). */
import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import { createApp } from "../src/index";
import { createMemoryRoutineStore } from "../src/routines";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });

describe("a slow chat send after a check-in button", () => {
  it("does not keep the routine job waiting", async () => {
    const events: EventEnvelope[] = [];
    let release = () => {};
    let sending = false;
    const app = await createApp(config, {
      publish: (e: EventEnvelope) => void events.push(e),
      readSettings: async () => ({ "routine.lunch.level": "commit" }),
      now: () => new Date("2026-11-23T04:31:00.000Z"),
      routineStore: createMemoryRoutineStore(),
      sendCheckinReply: () => {
        sending = true;
        return new Promise<void>((resolve) => (release = resolve));
      },
    });
    await app.inject({
      method: "POST",
      url: "/weeks",
      headers: { "x-user-id": "u1" },
      payload: { firstDay: "2026-11-23" },
    });
    await app.runRoutineJob(new Date("2026-11-23T04:31:00.000Z"));
    const ask = events.find((e) => e.type === "ask.routine_checkin")!;
    const reply = app.onReplyReceived({
      id: "r1",
      type: "notify.reply_received",
      occurredAt: "2026-11-23T04:31:00.000Z",
      userId: "u1",
      schemaVersion: 1,
      payload: {
        questionId: (ask.payload as { questionId: string }).questionId,
        sourceService: "schedule",
        kind: "routine_checkin",
        value: "done",
        answeredAt: "2026-11-23T04:31:00.000Z",
        via: "web",
      },
    } as EventEnvelope);
    await app.runRoutineJob(new Date("2026-11-23T04:32:00.000Z"));
    // Nor the acknowledgement of the reply, which would hold the taps behind it.
    await reply;
    expect(sending).toBe(true);
    release();
    await app.close();
  });
});
