import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

// Checked without a database, so it also runs where the PostgreSQL test is skipped.
describe("LLM key storage configuration", () => {
  it("forces row-level security on the key table", () => {
    const migration = read("../drizzle/0000_llm_keys.sql");
    expect(migration).toContain('ALTER TABLE "ai"."llm_key" ENABLE ROW LEVEL SECURITY');
    expect(migration).toContain('ALTER TABLE "ai"."llm_key" FORCE ROW LEVEL SECURITY');
  });

  it("gives the ai container the keys that seal and open stored LLM keys", () => {
    const compose = read("../../../infra/docker-compose.yml");
    const ai = /\n {2}ai:\n([\s\S]*?)\n {2}notify:\n/.exec(compose)?.[1];
    for (const name of ["SECRETS_MASTER_KEY", "SECRETS_KEY_ID", "SECRETS_PREVIOUS_KEYS"]) {
      expect(ai).toContain(`${name}: \${${name}`);
    }
  });
});
