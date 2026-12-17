import { describe, expect, it } from "vitest";
import { createMailauthVerifier } from "../src/dkim";
import { processInbound, type PipelineDeps } from "../src/pipeline";
import { MemoryIngestStore } from "../src/store";
import { BANK_ADDRESS, BANK_DOMAIN, buildMail, testResolver } from "./fixtures";

const NOW = new Date("2026-11-26T04:00:00.000Z");

const deps = (store: MemoryIngestStore): PipelineDeps => {
  let seq = 0;
  return {
    store,
    verifyDkim: createMailauthVerifier(testResolver),
    users: { resolve: async () => ({ userId: "u1", emailConsent: true }) },
    senderMap: [{ senderKey: "bank", senderAddress: BANK_ADDRESS, dkimDomain: BANK_DOMAIN }],
    templates: [],
    publish: async () => {},
    newId: () => `id-${++seq}`,
    settings: { maxEmailBytes: 1048576, holdMatchWindowHours: 72 },
  };
};

describe("raw mail archive", () => {
  it("archives accepted bank mail for its own user only", async () => {
    const store = new MemoryIngestStore();
    const outcome = await processInbound(
      { toAddress: "u-t@in.example.test", raw: await buildMail() },
      deps(store),
      NOW,
    );
    if (outcome.state === "unknown_address") throw new Error("unexpected");
    expect((await store.findRawMail("u1", outcome.receiptId))?.body).toContain("150,000");
    expect(await store.findRawMail("u2", outcome.receiptId)).toBeNull();
  });

  it("keeps no body of a mail that was not accepted", async () => {
    const store = new MemoryIngestStore();
    const outcome = await processInbound(
      { toAddress: "u-t@in.example.test", raw: await buildMail({ sign: "forged" }) },
      deps(store),
      NOW,
    );
    if (outcome.state === "unknown_address") throw new Error("unexpected");
    expect(outcome.state).toBe("rejected");
    expect(await store.findRawMail("u1", outcome.receiptId)).toBeNull();
  });
});
