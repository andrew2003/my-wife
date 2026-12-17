import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_REDELIVERY,
  jetstreamName,
  settleMessage,
  UndeliverableMessageError,
  type DurableMessage,
  type RedeliveryPolicy,
} from "../src/jetstream";

const policy: RedeliveryPolicy = { ackWaitMs: 1_000, maxDeliveries: 4, backoffMs: [10, 20] };

function message(deliveryCount: number) {
  return {
    subject: "receipt.parsed",
    data: new TextEncoder().encode("{}"),
    string: () => "{}",
    info: { deliveryCount, streamSequence: 7 },
    ack: vi.fn(),
    nak: vi.fn(),
    working: vi.fn(),
  } satisfies DurableMessage;
}

const fail = () => Promise.reject(new Error("database down"));
const invalid = () => Promise.reject(new UndeliverableMessageError("invalid_event"));
const succeed = () => Promise.resolve();

describe("settleMessage", () => {
  it.each([
    // name, delivery, handler, dead letter works, handled, dead lettered, ack, nak delay
    ["acks a handled message", 1, succeed, true, true, false, true, undefined],
    ["waits after the first failure", 1, fail, true, true, false, false, 10],
    ["waits longer after the second", 2, fail, true, true, false, false, 20],
    ["keeps the last delay", 3, fail, true, true, false, false, 20],
    ["sets the last failure aside", 4, fail, true, true, true, true, undefined],
    ["sets an invalid message aside at once", 1, invalid, true, true, true, true, undefined],
    ["keeps it when setting aside fails", 4, fail, false, true, true, false, 20],
    ["does not run a message that crashed", 5, succeed, true, false, true, true, undefined],
  ] as const)("%s", async (_name, delivery, handler, deadWorks, handled, dead, ack, delay) => {
    const msg = message(delivery);
    const handle = vi.fn(handler);
    const deadLetter = vi.fn(deadWorks ? succeed : fail);
    await settleMessage(msg, {
      handle,
      deadLetter,
      policy,
      log: { warn: vi.fn(), error: vi.fn() },
    });
    expect(handle).toHaveBeenCalledTimes(handled ? 1 : 0);
    expect(deadLetter).toHaveBeenCalledTimes(dead ? 1 : 0);
    expect(msg.ack).toHaveBeenCalledTimes(ack ? 1 : 0);
    if (delay === undefined) expect(msg.nak).not.toHaveBeenCalled();
    else expect(msg.nak).toHaveBeenCalledWith(delay);
  });

  it("tells the server a slow handler is still working", async () => {
    vi.useFakeTimers();
    const msg = message(1);
    let finish = () => {};
    const done = settleMessage(msg, {
      handle: () => new Promise<void>((resolve) => (finish = resolve)),
      deadLetter: succeed,
      policy,
      log: { warn: vi.fn(), error: vi.fn() },
    });
    await vi.advanceTimersByTimeAsync(1_100);
    expect(msg.working).toHaveBeenCalledTimes(2);
    finish();
    await done;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(msg.working).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
  });

  it("retries for at least a day before it sets a failing message aside", () => {
    const { backoffMs, maxDeliveries } = DEFAULT_REDELIVERY;
    let total = 0;
    for (let i = 0; i < maxDeliveries - 1; i += 1) {
      total += backoffMs[Math.min(i, backoffMs.length - 1)]!;
    }
    expect(total).toBeGreaterThanOrEqual(24 * 60 * 60 * 1000);
  });
});

describe("jetstreamName", () => {
  it.each([
    ["", "RECEIPTS"],
    ["feat_42", "RECEIPTS-feat_42"],
  ])("isolates prefix %j", (prefix, expected) => {
    expect(jetstreamName("RECEIPTS", prefix)).toBe(expected);
  });

  it("removes characters a stream name cannot hold without merging two prefixes", () => {
    const dotted = jetstreamName("RECEIPTS", "a.b");
    expect(dotted).toMatch(/^RECEIPTS-a_b-[0-9a-f]+$/);
    expect(dotted).not.toBe(jetstreamName("RECEIPTS", "a_b"));
  });
});
