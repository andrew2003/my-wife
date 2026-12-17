import { describe, expect, it } from "vitest";
import type { EventEnvelope } from "@my-wife/contracts";
import { InMemoryFaultStore } from "../src/fault";
import { createProductionDeps } from "../src/production";
import { config } from "./fault-fixtures";

describe("createProductionDeps", () => {
  it("wires the durable store, the settings reader and the publisher on the bus", async () => {
    const published: { subject: string; data: string }[] = [];
    const faultStore = new InMemoryFaultStore();
    const deps = createProductionDeps({
      config: { ...config, natsSubjectPrefix: "branch" },
      env: { IDENTITY_URL: "http://identity:4001" },
      nats: {
        isClosed: () => false,
        publish: (subject: string, data: string) => void published.push({ subject, data }),
      },
      faultStore,
    });
    expect(deps.faultStore).toBe(faultStore);
    expect(deps.readFaultSettings).toBeTypeOf("function");
    const event = { id: "e1", type: "fault.opened" } as EventEnvelope;
    await deps.publish!(event);
    expect(published).toEqual([{ subject: "branch.fault.opened", data: JSON.stringify(event) }]);
  });
});
