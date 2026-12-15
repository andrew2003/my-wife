import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MemorySampleBudgetStore, MemoryWeeklyMenuStore } from "@my-wife/budget";
import { MemoryIngestStore } from "@my-wife/ingest";
import { createMemoryPlanStore } from "@my-wife/schedule";
import { DEMO_RECEIPT_ID, DEMO_BANK_ACCOUNT_NUMBER, seedDemoData } from "../src/demo-data";
import { PROBE_PATHS } from "../src/api-probe";
import { DEMO_USER_ID } from "../src/demo-state";

const NOW = new Date("2026-11-27T01:00:00.000Z");
const WEB = join(__dirname, "../../web");

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    if (["node_modules", ".next", "test", "e2e"].includes(name)) return [];
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return /\.(ts|tsx|json)$/.test(name) ? [path] : [];
  });
}

describe("canvas demo seed", () => {
  it("uses a made-up bank account, in the reserved 999 range, for the receipt", async () => {
    expect(DEMO_BANK_ACCOUNT_NUMBER).toMatch(/^999\d{7}$/);
    const receipts = new MemoryIngestStore();
    await seedDemoData({
      userId: DEMO_USER_ID,
      now: () => NOW,
      locale: "vi",
      budget: { store: new MemorySampleBudgetStore(), menus: new MemoryWeeklyMenuStore() },
      planStore: createMemoryPlanStore(),
      receipts,
    });
    const receipt = await receipts.findById(DEMO_RECEIPT_ID);
    expect(DEMO_BANK_ACCOUNT_NUMBER.endsWith(receipt?.fields?.bankAccountHint ?? "!")).toBe(true);
  });

  it("has no invitation route left in the probe", () => {
    expect(PROBE_PATHS.filter((p) => p.includes("invitation"))).toEqual([]);
  });

  it("never renders the demo sign-in helper in the web UI", () => {
    const hits = sources(WEB).filter((f) =>
      /DEMO_LOGIN|demo-login|:4100/.test(readFileSync(f, "utf8")),
    );
    expect(hits).toEqual([]);
  });
});
