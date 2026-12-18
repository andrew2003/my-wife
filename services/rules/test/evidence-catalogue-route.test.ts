import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { EvidenceCatalogueResponseSchema } from "@my-wife/contracts";
import { createApp } from "../src/app";
import { ACCEPTED_EVIDENCE_KINDS } from "../src/evidence";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const USER = "11111111-1111-4111-8111-111111111111";

const get = (user: string | null = USER) =>
  createApp(config, {}).inject({
    method: "GET",
    url: "/faults/evidence-catalogue",
    headers: user ? { "x-user-id": user } : {},
  });

describe("GET /faults/evidence-catalogue", () => {
  it("requires the forwarded user id", async () => {
    expect((await get(null)).statusCode).toBe(401);
  });

  it("returns seven rows that parse with the shared schema", async () => {
    const res = await get();
    expect(res.statusCode).toBe(200);
    const parsed = EvidenceCatalogueResponseSchema.parse(res.json());
    if (!parsed.ok) throw new Error("expected ok");
    expect(parsed.data.rows).toHaveLength(7);
    for (const row of parsed.data.rows) {
      expect(row.kinds.length).toBeGreaterThan(0);
      expect(row.ruleKey).toBe(`rules.evidence_rule.${row.key}`);
      expect(row.kinds).toEqual([...ACCEPTED_EVIDENCE_KINDS[row.faultType]]);
    }
  });

  it("lists the abandoned committed habit as the seventh row with its accepted kinds", async () => {
    const parsed = EvidenceCatalogueResponseSchema.parse((await get()).json());
    if (!parsed.ok) throw new Error("expected ok");
    const seventh = parsed.data.rows[6]!;
    expect(seventh.key).toBe("abandoned_habit");
    expect(seventh.faultType).toBe("routine_missed");
    expect(seventh.kinds).toEqual([...ACCEPTED_EVIDENCE_KINDS.routine_missed]);
    expect(parsed.data.rows.slice(0, 6).map((r) => r.key)).toEqual([
      "late_start",
      "no_face",
      "camera_off",
      "tab_away",
      "wake_late",
      "bedtime_missed",
    ]);
  });
});
