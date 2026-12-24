/** The bus side of a check-in button (#1720). */
import { describe, expect, it, vi } from "vitest";
import { EVENT_SCHEMA_VERSION, type EventEnvelope } from "@my-wife/contracts";
import { REPLY_RETRY_DELAYS_MS, runReplyConsumer } from "../src/reply-consumer";

const reply = {
  id: "r1",
  type: "notify.reply_received",
  occurredAt: "2026-11-23T04:31:00.000Z",
  userId: "u1",
  schemaVersion: EVENT_SCHEMA_VERSION,
  payload: {
    questionId: "checkin.lunch.2026-11-23.0123456789abcdef",
    sourceService: "schedule",
    kind: "routine_checkin",
    value: "done",
    answeredAt: "2026-11-23T04:31:00.000Z",
    via: "chat",
  },
};

async function consume(handler: (e: EventEnvelope) => Promise<void>, bodies: string[]) {
  const subscribe = vi.fn(() =>
    (async function* () {
      for (const body of bodies) yield { string: () => body };
    })(),
  );
  const waits: number[] = [];
  await runReplyConsumer({
    nats: { subscribe },
    prefix: "p",
    handler,
    log: { warn: () => {}, error: () => {} },
    sleep: async (ms) => void waits.push(ms),
  });
  return { subscribe, waits };
}

describe("the reply consumer", () => {
  it("tries a failed tap again, since a lost one would raise a fault", async () => {
    const handler = vi.fn().mockRejectedValueOnce(new Error("down")).mockResolvedValue(undefined);
    const { subscribe, waits } = await consume(handler, ["not json", JSON.stringify(reply)]);
    await vi.waitFor(() => expect(handler).toHaveBeenCalledTimes(2));
    expect(subscribe).toHaveBeenCalledWith("p.notify.reply_received", { queue: "schedule" });
    expect(waits).toEqual([REPLY_RETRY_DELAYS_MS[0]]);
  });

  it("gives up after its last wait", async () => {
    const handler = vi.fn().mockRejectedValue(new Error("down"));
    await consume(handler, [JSON.stringify(reply)]);
    await vi.waitFor(() => expect(handler).toHaveBeenCalledTimes(REPLY_RETRY_DELAYS_MS.length + 1));
  });
});
