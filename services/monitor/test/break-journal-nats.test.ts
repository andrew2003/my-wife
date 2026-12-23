import { afterAll, describe, expect, it } from "vitest";
import { connectNats, jetstreamName } from "@my-wife/service-kit";
import type { BreakEntry } from "../src/break-store";
import { createBreakJournal } from "../src/start-journal";

const url = process.env.NATS_URL;
const prefix = `t1599_${process.pid}_${Date.now()}`;

// Runs against the shared stack under its own subject prefix; skipped only without NATS_URL.
describe.skipIf(!url)("pause journal (NATS JetStream)", () => {
  let nats: Awaited<ReturnType<typeof connectNats>>;

  afterAll(async () => {
    const jsm = await nats.jetstreamManager();
    await jsm.streams.delete(jetstreamName("MONITOR_BREAK_JOURNAL", prefix)).catch(() => undefined);
    await nats.drain();
  });

  it("keeps an entry for the next process until it is removed", async () => {
    nats = await connectNats(url!, "monitor-test");
    const first = await createBreakJournal(nats, prefix);
    expect(await first.read()).toEqual([]);
    const entry: BreakEntry = {
      writer: "w1",
      record: {
        rev: 1,
        pause: {
          id: "b1",
          userId: "u1",
          sessionId: "s1",
          kind: "manual",
          startedAt: "2026-12-24T02:00:00.000Z",
          allowedUntil: "2026-12-24T02:15:00.000Z",
          endedAt: null,
        },
      },
    };
    const id = await first.append(entry);
    const next = await createBreakJournal(nats, prefix);
    expect(await next.read()).toEqual([{ id, entry }]);
    await next.remove(id);
    expect(await next.read()).toEqual([]);
  });
});
