import { describe, expect, it } from "vitest";
import { ensureRulesStreams } from "../src/event-streams";

describe("ensureRulesStreams", () => {
  it("creates the event stream, the receipt stream and the dead-letter stream before rules starts", async () => {
    const created: { name: string; subjects: string[] }[] = [];
    const nats = {
      jetstreamManager: async () => ({
        streams: {
          add: async (cfg: { name: string; subjects: string[] }) => void created.push(cfg),
        },
      }),
    };
    await ensureRulesStreams(nats as never, "p");
    expect(created.map((c) => c.name)).toEqual([
      "RULES_EVENTS-p",
      "RECEIPTS-p",
      "RULES_EVENTS_DEAD-p",
    ]);
    expect(created[0]!.subjects).toContain("p.week.closed");
    expect(created[0]!.subjects).toContain("p.incident.*");
  });
});
