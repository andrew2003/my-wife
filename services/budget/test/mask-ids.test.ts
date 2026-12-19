import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { maskIds } from "./mask-ids";

/** A v4 id whose groups spell out digit values that the leak checks look for. */
const unlucky = (tail: string) => `01010102-0103-4101-9704-${tail.padStart(12, "0")}`;

describe("maskIds", () => {
  it.each([
    "0101",
    "0102",
    "0103",
    "970400",
    "555555555",
    "12345678",
    "9990000101",
    "9990000102",
    "9990000103",
  ])("never leaves %s to be matched inside an id", (value) => {
    const id = unlucky(value);
    const body = JSON.stringify({
      cycleId: id,
      upper: id.toUpperCase(),
      eventId: `txn-recorded-${id}`,
      revision: `${id}-rev-2`,
      byId: { [id]: [id, id] },
    });
    expect(body).toContain(value);
    expect(maskIds(body)).not.toContain(value);
  });

  it.each([
    "9990000101",
    "9990000102",
    "9990000103",
    "0101",
    "0102",
    "0103",
    "970400",
    "NGUYEN VAN MAU",
    "alerts@bank.example",
    "Balance change",
  ])("keeps %s wherever it appears in data", (value) => {
    const id = randomUUID();
    const bodies = [
      { id, accountNumber: value },
      { id, note: `paid to ${value} today` },
      { id, accountId: value },
      { rows: [{ id, cells: [{ field: "account", value }] }] },
      { [value]: id },
      // A value glued to an id is still data.
      { note: `${value}-${id}` },
      { note: `${id}-${value}` },
      // Not the shape of an id: the groups have the wrong lengths.
      { note: `${value}-0000-0000` },
    ];
    for (const body of bodies) expect(maskIds(JSON.stringify(body))).toContain(value);
  });

  it("keeps a numeric data field and a long digit run", () => {
    const text = JSON.stringify({ id: randomUUID(), amountVnd: 970400, ref: "1234567890123" });
    expect(maskIds(text)).toContain("970400");
    expect(maskIds(text)).toContain("1234567890123");
  });
});
