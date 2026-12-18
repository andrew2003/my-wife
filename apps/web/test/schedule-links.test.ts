import { existsSync, readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("..", import.meta.url));
const read = (path: string) => readFileSync(`${root}/${path}`, "utf8");

describe("internal links of the schedule screen", () => {
  const sources = readdirSync(`${root}/components`)
    .filter((name) => name.startsWith("schedule-"))
    .map((name) => read(`components/${name}`));
  const links = [...new Set(sources.join("\n").match(/(?<=href=")\/[^"?#]*/g) ?? [])];

  it("finds the links", () => {
    expect(links.length).toBeGreaterThan(0);
  });
  it.each(links)("%s has a page", (href) => {
    expect(existsSync(`${root}/app${href}/page.tsx`)).toBe(true);
  });
  it("sends the pages that are not built yet to the ones that exist today", () => {
    expect(read("app/schedule/sheet/page.tsx")).toContain('redirect("/schedule/timetable")');
    // The focus screen lives at its own path now; the old /monitor path sends visitors there.
    expect(read("app/schedule/focus/page.tsx")).toContain("FocusSessionScreen");
    expect(read("app/monitor/page.tsx")).toContain("/schedule/focus");
  });
});
