import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const compose = (file: string) =>
  readFileSync(join(__dirname, "..", "..", "..", "infra", file), "utf8");

/** The lines of one service block: from `  name:` to the next line indented two or less. */
const block = (file: string, name: string) =>
  new RegExp(`^  ${name}:\\n((?: {4}.*\\n|\\n)*)`, "m").exec(compose(file))?.[1] ?? "";

const line = (text: string, key: string) => new RegExp(`^ +${key}: .*$`, "m").exec(text)?.[0];

describe("compose settings of the Google Calendar link", () => {
  it.each(["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "WEB_URL"])(
    "gives sync the same %s as identity",
    (key) => {
      const identity = line(block("docker-compose.yml", "identity"), key);
      expect(identity).toBeDefined();
      expect(line(block("docker-compose.yml", "sync"), key)).toBe(identity);
    },
  );

  it("gives sync the public address of the tunnel deploy too", () => {
    const file = "docker-compose.cloudflare.yml";
    const identity = line(block(file, "identity"), "WEB_URL");
    expect(identity).toBeDefined();
    expect(line(block(file, "sync"), "WEB_URL")).toBe(identity);
  });
});
