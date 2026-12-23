import { readFileSync } from "node:fs";
import { simpleParser } from "mailparser";
import { describe, expect, it } from "vitest";

// HTML-only mail reaches the parsers through mailparser -> html-to-text -> htmlparser2 ->
// domutils, so these cover both the resolved versions and the text they produce.

const lockfile = readFileSync(new URL("../../../pnpm-lock.yaml", import.meta.url), "utf8");

const resolvedVersions = (name: string): string[] => [
  ...new Set(
    [...lockfile.matchAll(new RegExp(`^ {2}${name}@(\\d+\\.\\d+\\.\\d+)`, "gm"))].map((m) => m[1]!),
  ),
];

const atLeast = (version: string, floor: string): boolean =>
  version.localeCompare(floor, "en", { numeric: true }) >= 0;

const htmlMail = (html: string): string =>
  [
    "From: bank@example.test",
    "Subject: Transaction",
    "Content-Type: text/html; charset=utf-8",
    "",
    html,
  ].join("\r\n");

describe("domutils", () => {
  it("resolves to no version below 4.1.0", () => {
    const versions = resolvedVersions("domutils");
    expect(versions.length).toBeGreaterThan(0);
    expect(versions.filter((v) => !atLeast(v, "4.1.0"))).toEqual([]);
  });
});

describe("HTML-only bank mail", () => {
  it("is turned into text with its amounts, entities and table cells", async () => {
    const parsed = await simpleParser(
      htmlMail(
        "<html><head><style>p { color: red }</style></head><body>" +
          "<p>S&#7889; ti&#7873;n:&nbsp;<b>150,000</b> VND</p>" +
          "<table><tr><td>Ref</td><td>FT123 &amp; 456</td></tr></table>" +
          "</body></html>",
      ),
    );
    expect(parsed.text).toMatch(/Số tiền:\s150,000 VND/);
    expect(parsed.text).toContain("FT123 & 456");
    expect(parsed.text).not.toContain("color: red");
  });

  it("survives a deeply nested body", async () => {
    const depth = 500;
    const parsed = await simpleParser(
      htmlMail("<div>".repeat(depth) + "150,000 VND" + "</div>".repeat(depth)),
    );
    expect(parsed.text).toContain("150,000 VND");
  });
});
