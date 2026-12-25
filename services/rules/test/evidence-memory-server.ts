/**
 * The rules app in its own process, for `evidence-memory.test.ts`. Stored files are discarded, so
 * the process holds only what the upload itself needs.
 */
import { loadConfig } from "@my-wife/config";
import { createApp } from "../src/app";
import { InMemoryEvidenceStore } from "../src/evidence";
import { createAiEvidenceReader } from "../src/evidence-reader";
import { InMemoryFaultStore } from "../src/fault";

const T0 = new Date("2026-11-26T03:00:00.000Z");

class DiscardingStore extends InMemoryEvidenceStore {
  stored = 0;
  override put() {
    this.stored += 1;
  }
}

const store = new DiscardingStore();
const app = createApp(loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" }), {
  faultStore: new InMemoryFaultStore(),
  evidenceStore: store,
  now: () => T0,
  evidenceSealKey: Buffer.alloc(32, 1),
  // The real reader, so that what it sends to `ai` counts; the `ai` side is the parent process.
  readEvidence: createAiEvidenceReader({ aiUrl: () => process.env.AI_URL! }),
});
app.get("/memory", async () => ({
  maxRssBytes: process.resourceUsage().maxRSS * 1024,
  stored: store.stored,
}));
await app.listen({ host: "127.0.0.1", port: 0 });
process.send!({ port: (app.server.address() as { port: number }).port });
