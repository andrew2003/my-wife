import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const read = (file: string) =>
  readFileSync(join(import.meta.dirname, "..", "app", file), "utf8").replace(
    /\/\*[\s\S]*?\*\//g,
    "",
  );

/** The bodies of every `@media (max-width: 820px)` block of a stylesheet. */
const narrow = (css: string) =>
  [...css.matchAll(/@media \(max-width: 820px\) \{((?:[^{}]*\{[^{}]*\})*)\s*\}/g)]
    .map((match) => match[1])
    .join("\n");

describe("budget page headings", () => {
  it.each([
    ["budget.css", ".budget-title"],
    ["budget-sheet.css", ".bsheet h1"],
  ])("are 36px wide and 28px at 820px and below (%s)", (file, selector) => {
    const css = read(file);
    const rule = (size: number) => new RegExp(`${selector} \\{[^}]*font-size: ${size}px;`);
    expect(css).toMatch(rule(36));
    expect(narrow(css)).toMatch(rule(28));
    // The narrow size has to come after the wide one to win.
    expect(css.lastIndexOf("font-size: 36px")).toBeLessThan(css.search(rule(28)));
  });
});
