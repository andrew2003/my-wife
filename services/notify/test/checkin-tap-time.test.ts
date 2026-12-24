/** A check-in button counts by the time of the tap, not of its processing (#1727). */
import { describe, expect, it } from "vitest";
import { EVENT_SCHEMA_VERSION } from "@my-wife/contracts";
import { SimClock } from "@my-wife/test-kit";
import type { PublishedEvent } from "../src/channels/channel-service";
import { InMemoryQuestionStore, QuestionService } from "../src/questions/question-service";
import { isClosedCheckin } from "../src/questions/routine-checkin";

const ASKED = "2026-11-23T04:31:00.000Z";
const ENDS = "2026-11-23T06:46:00.000Z";

async function setup(type: string, kind: string) {
  const clock = new SimClock(ASKED);
  const events: PublishedEvent[] = [];
  const store = new InMemoryQuestionStore();
  const questions = new QuestionService({
    store,
    clock,
    defaultLocale: "en",
    publish: async (e) => void events.push(e),
    deliver: async () => undefined,
  });
  await questions.handleEvent({
    id: "evt-1",
    type,
    occurredAt: ASKED,
    userId: "u1",
    schemaVersion: EVENT_SCHEMA_VERSION,
    payload: {
      questionId: "q1",
      kind,
      subjectRef: "routine:lunch",
      options: [{ value: "done", labelKey: "routine.checkin_button" }],
      expiresAt: ENDS,
      params: {},
    },
  });
  const tap = (at: string) => questions.answer("u1", "q1", "done", "chat", at);
  const replies = () => events.filter((e) => e.name === "notify.reply_received");
  return { clock, store, questions, tap, replies };
}

describe("a check-in tap processed late", () => {
  // [tap, processed, expiry sweep ran first, accepted]
  it.each([
    ["2026-11-23T06:45:59.000Z", "2026-11-23T06:46:05.000Z", false, true],
    ["2026-11-23T06:45:59.000Z", "2026-11-23T06:47:00.000Z", true, true],
    ["2026-11-23T06:46:00.000Z", "2026-11-23T06:46:05.000Z", false, false],
    ["2026-11-23T06:50:00.000Z", "2026-11-23T06:50:00.000Z", true, false],
  ])("tapped %s, processed %s, swept %s", async (tapped, processed, swept, accepted) => {
    const t = await setup("ask.routine_checkin", "routine_checkin");
    await t.clock.advanceTo(processed);
    if (swept) await t.questions.expireDue();
    expect(await t.tap(tapped)).toBe(accepted);
    expect(t.replies()).toHaveLength(accepted ? 1 : 0);
    if (accepted) expect(t.replies()[0]!.payload).toMatchObject({ answeredAt: tapped });
    const record = await t.store.get("q1");
    expect(isClosedCheckin(record, "u1", new Date(tapped))).toBe(!accepted);
  });

  it("is accepted once", async () => {
    const t = await setup("ask.routine_checkin", "routine_checkin");
    await t.clock.advanceTo("2026-11-23T06:47:00.000Z");
    await t.questions.expireDue();
    expect(await t.tap("2026-11-23T06:40:00.000Z")).toBe(true);
    expect(await t.tap("2026-11-23T06:41:00.000Z")).toBe(false);
  });

  it("leaves other questions closed once their time is over", async () => {
    const t = await setup("ask.budget_category", "budget_category");
    await t.clock.advanceTo("2026-11-23T06:47:00.000Z");
    expect(await t.tap("2026-11-23T06:40:00.000Z")).toBe(false);
  });
});
