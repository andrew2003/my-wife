import { describe, expect, it } from "vitest";
import { createReasonDrainCheck } from "../src/fault-stream";

const CUTOFF = new Date("2026-11-30T00:01:00.000Z");
const before = new Date("2026-11-29T23:59:00.000Z");
const after = new Date("2026-11-30T00:02:00.000Z");

/** Only the two JetStream reads the check makes. */
function fakeNats(state: { pending: number; unacked: number; next?: Date }) {
  const read: number[] = [];
  const nats = {
    jetstreamManager: async () => ({
      consumers: {
        info: async () => ({
          num_pending: state.pending,
          num_ack_pending: state.unacked,
          ack_floor: { stream_seq: 4 },
        }),
      },
      streams: {
        getMessage: async (_stream: string, q: { seq: number }) => {
          read.push(q.seq);
          if (!state.next) throw new Error("no message found");
          return { time: state.next };
        },
      },
    }),
  };
  return { nats: nats as never, read };
}

describe("createReasonDrainCheck", () => {
  const cases = [
    { name: "nothing left", pending: 0, unacked: 0, next: undefined, drained: true },
    {
      name: "queued since before the cutoff",
      pending: 2,
      unacked: 0,
      next: before,
      drained: false,
    },
    { name: "in delivery or redelivery", pending: 0, unacked: 1, next: before, drained: false },
    { name: "published at the cutoff", pending: 1, unacked: 0, next: CUTOFF, drained: false },
    { name: "only later events left", pending: 1, unacked: 1, next: after, drained: true },
  ];

  it.each(cases)("$name", async (c) => {
    const { nats, read } = fakeNats(c);
    expect(await createReasonDrainCheck(nats, "p")(CUTOFF)).toBe(c.drained);
    // The oldest message not yet acknowledged follows the acknowledgement floor.
    if (c.pending + c.unacked > 0) expect(read).toEqual([5]);
  });

  it("fails when the oldest waiting message cannot be read", async () => {
    const { nats } = fakeNats({ pending: 1, unacked: 0 });
    await expect(createReasonDrainCheck(nats, "p")(CUTOFF)).rejects.toThrow("no message found");
  });
});
