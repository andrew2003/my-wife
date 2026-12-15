import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const root = resolve(__dirname, "../../..");
const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: root })
  .toString()
  .split("\0")
  .filter(Boolean);

describe("private receipt fixtures", () => {
  it("ignores the generated fixture directory", () => {
    const ignored = execFileSync("git", ["check-ignore", "factory/fixtures/emails/sample.eml"], {
      cwd: root,
    }).toString();
    expect(ignored.trim()).toBe("factory/fixtures/emails/sample.eml");
  });

  it("commits nothing under it except the placeholder", () => {
    const committed = tracked.filter((f) => f.startsWith("factory/fixtures/emails/"));
    expect(committed).toEqual(["factory/fixtures/emails/.gitkeep"]);
  });

  it("commits no mail file and no private key outside synthetic tests", () => {
    expect(tracked.filter((f) => /\.(eml|msg|pem|key)$/.test(f))).toEqual([]);
  });

  it("contains no full account number in committed ingest tests or source", () => {
    const files = tracked.filter(
      (f) => f.startsWith("services/ingest/") && /\.(ts|json|txt)$/.test(f),
    );
    const offenders = files.filter((f) =>
      /(account|acct|stk)\D{0,12}\d{8,}/i.test(readFileSync(resolve(root, f), "utf8")),
    );
    expect(offenders).toEqual([]);
  });
});
