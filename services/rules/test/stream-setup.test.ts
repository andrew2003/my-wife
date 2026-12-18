import { describe, expect, it, vi } from "vitest";
import { createStreamsOnce } from "../src/stream-setup";

const connection = () => ({
  drain: vi.fn(async () => undefined),
  close: vi.fn(async () => undefined),
});

describe("createStreamsOnce (rules one-shot)", () => {
  it("retries until JetStream is ready, closing every failed connection and draining the last", async () => {
    const opened: ReturnType<typeof connection>[] = [];
    let failures = 2;
    await createStreamsOnce({
      connect: async () => {
        const next = connection();
        opened.push(next);
        return next;
      },
      ensure: async () => {
        if (failures-- > 0) throw new Error("JetStream not ready");
      },
      attempts: 5,
      retryDelayMs: 0,
    });
    expect(opened).toHaveLength(3);
    expect(opened.map((c) => c.close.mock.calls.length)).toEqual([1, 1, 0]);
    expect(opened[2]!.drain).toHaveBeenCalledTimes(1);
  });

  it("gives up with the error once the attempts are used", async () => {
    await expect(
      createStreamsOnce({
        connect: async () => connection(),
        ensure: async () => {
          throw new Error("down");
        },
        attempts: 2,
        retryDelayMs: 0,
      }),
    ).rejects.toThrow("down");
  });
});
