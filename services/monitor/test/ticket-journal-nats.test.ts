import { afterAll, describe, expect, it } from "vitest";
import { connectNats, jetstreamName } from "@my-wife/service-kit";
import { createTicketJournal } from "../src/start-journal";
import type { TicketEntry } from "../src/ticket-store";

const url = process.env.NATS_URL;
const prefix = `t1589_${process.pid}_${Date.now()}`;

// Runs against the shared stack under its own subject prefix; skipped only without NATS_URL.
describe.skipIf(!url)("reason ticket journal (NATS JetStream)", () => {
  let nats: Awaited<ReturnType<typeof connectNats>>;

  afterAll(async () => {
    const jsm = await nats.jetstreamManager();
    const name = jetstreamName("MONITOR_TICKET_JOURNAL", prefix);
    await jsm.streams.delete(name).catch(() => undefined);
    await nats.drain();
  });

  it("keeps an entry for the next process until it is removed", async () => {
    nats = await connectNats(url!, "monitor-test");
    const first = await createTicketJournal(nats, prefix);
    expect(await first.read()).toEqual([]);
    const entry: TicketEntry = {
      writer: "w1",
      record: {
        signalRef: "late_start-b1",
        rev: 1,
        ticket: {
          id: "t1",
          userId: "u1",
          sessionId: "b1",
          signal: "late_start",
          signalRef: "late_start-b1",
          state: "open",
          occurredAt: "2026-12-24T02:00:00.000Z",
          createdAt: "2026-12-24T02:11:00.000Z",
        },
      },
    };
    const id = await first.append(entry);
    const next = await createTicketJournal(nats, prefix);
    expect(await next.read()).toEqual([{ id, entry }]);
    await next.remove(id);
    expect(await next.read()).toEqual([]);
  });
});
