import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import en from "../locales/en.json";
import vi_ from "../locales/vi.json";
import { areaForRoute, NAV_ITEMS } from "../lib/nav";

/*
 * The `/contract` screen is gone (MW-283): its commitment is read and signed on the budget sheet,
 * whose states, signature and locks are tested in budget-sheet-rules.test.ts.
 */
describe("the old contract page", () => {
  it("redirects to the rewards and penalties of the next cycle", () => {
    const page = readFileSync(new URL("../app/contract/page.tsx", import.meta.url), "utf8");
    expect(page).toContain('redirect("/budget/sheet?tab=rules&cycle=next")');
    expect(areaForRoute("/contract")).toBe("budget");
  });

  it("leaves no code, navigation item or wording behind", () => {
    for (const file of [
      "../lib/contract-page.ts",
      "../components/contract-page-screen.tsx",
      "../components/contract-page-view.tsx",
    ]) {
      expect(existsSync(new URL(file, import.meta.url))).toBe(false);
    }
    expect(NAV_ITEMS.some((n) => n.href === "/contract")).toBe(false);
    for (const locale of [en, vi_] as Record<string, string>[]) {
      expect(
        Object.keys(locale).filter((k) => k.startsWith("contract.page.") || k === "nav.contract"),
      ).toEqual([]);
    }
  });
});
