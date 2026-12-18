import { describe, expect, it } from "vitest";
import type { EventEnvelope } from "@my-wife/contracts";
import { createDrizzleStores } from "../src/drizzle-stores";
import { createProductionDeps } from "../src/production";
import { config } from "./fault-fixtures";

describe("createProductionDeps", () => {
  it("wires the durable stores, the settings reader and the publisher on the bus", async () => {
    const published: { subject: string; data: string }[] = [];
    // Building the stores touches no database.
    const stores = createDrizzleStores({} as never);
    const deps = createProductionDeps({
      config: { ...config, natsSubjectPrefix: "branch" },
      env: { IDENTITY_URL: "http://identity:4001" },
      nats: {
        isClosed: () => false,
        publish: (subject: string, data: string) => void published.push({ subject, data }),
      } as never,
      stores,
    });
    expect(deps).toMatchObject(stores);
    expect(Object.keys(stores)).toHaveLength(9);
    expect(deps.readFaultSettings).toBeTypeOf("function");
    expect(deps.reasonsConsumedUpTo).toBeTypeOf("function");
    const event = { id: "e1", type: "fault.opened" } as EventEnvelope;
    await deps.publish!(event);
    expect(published).toEqual([{ subject: "branch.fault.opened", data: JSON.stringify(event) }]);
  });
});
