import { describe, expect, it } from "vitest";
import en from "../locales/en.json";
import vi from "../locales/vi.json";
import { NAV_ITEMS, areaForRoute } from "../lib/nav";
import FundingPage from "../app/budget/funding/page";
import CycleClosePage from "../app/cycle-close/page";

/** `redirect()` throws; the target is part of the digest. */
function redirectTarget(page: () => unknown): string | undefined {
  try {
    page();
  } catch (error) {
    return (error as { digest?: string }).digest?.split(";")[2];
  }
  return undefined;
}

const locales: Record<string, Record<string, string>> = { en, vi };

describe("screens replaced by the canvas", () => {
  it("leads the old funding page to the transfer list of the budget sheet", () => {
    expect(redirectTarget(FundingPage)).toBe("/budget/sheet?tab=transfers&cycle=current");
  });

  it("leads the old cycle close page to the budget history", () => {
    expect(redirectTarget(CycleClosePage)).toBe("/budget?tab=history");
  });

  it("offers no navigation entry to the cycle close page", () => {
    expect(NAV_ITEMS.map((i) => i.href)).not.toContain("/cycle-close");
    expect(areaForRoute("/cycle-close")).toBe("budget");
  });

  it("keeps no locale key of the old contract page or the removed navigation entry", () => {
    for (const dictionary of Object.values(locales)) {
      expect(Object.keys(dictionary).filter((k) => k.startsWith("contract."))).toEqual(
        Object.keys(dictionary).filter((k) => k.startsWith("contract.page.")),
      );
      expect(dictionary).not.toHaveProperty(["nav.cycle_close"]);
    }
  });

  it("names the privacy entry without export or deletion", () => {
    for (const dictionary of Object.values(locales)) {
      expect(dictionary["nav.privacy"]).toBe(dictionary["settings.section.privacy"]);
    }
  });
});
