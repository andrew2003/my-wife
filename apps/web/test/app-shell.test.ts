import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import en from "../locales/en.json";
import vi from "../locales/vi.json";
import { AppShell } from "../components/app-shell";
import { NAV_AREAS, EXCLUDED_ROUTES, areaForRoute, visibleAreas } from "../lib/nav";
import type { CurrentUser } from "../lib/session";

const user: CurrentUser = {
  id: "11111111-1111-4111-8111-111111111111",
  email: "an@example.com",
  state: "active",
  role: "user",
  locale: "vi",
  lastSeenAt: null,
};

const appDir = join(import.meta.dirname, "..", "app");

function pageRoutes(dir = appDir, prefix = ""): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (!statSync(full).isDirectory()) {
      if (name === "page.tsx") out.push(prefix || "/");
      continue;
    }
    out.push(...pageRoutes(full, `${prefix}/${name}`));
  }
  return out;
}

const render = (u: CurrentUser, locale: "vi" | "en" = "en") =>
  renderToStaticMarkup(h(AppShell, { locale, user: u, children: h("p", null, "content") }));

describe("route-to-area map", () => {
  it("places every page route in exactly one area or the excluded list", () => {
    for (const route of pageRoutes()) {
      const hits = NAV_AREAS.filter((a) => a.routes.includes(route)).map((a) => a.id);
      const excluded = EXCLUDED_ROUTES.includes(route);
      expect(hits.length + (excluded ? 1 : 0), route).toBe(1);
      if (!excluded) expect(areaForRoute(route)).toBe(hits[0]);
    }
  });

  it("matches concrete paths, including dynamic segments", () => {
    expect(areaForRoute("/receipts/abc-123")).toBe("budget");
    expect(areaForRoute("/schedule/review")).toBe("schedule");
    expect(areaForRoute("/inbox")).toBe("messages");
    expect(areaForRoute("/")).toBe("home");
    expect(areaForRoute("/onboarding")).toBeNull();
  });
});

describe("shell rendering", () => {
  it("hides admin items for a non-admin user", () => {
    expect(visibleAreas("user").flatMap((a) => a.items.map((i) => i.href))).not.toContain("/admin");
    expect(visibleAreas("admin").flatMap((a) => a.items.map((i) => i.href))).toContain("/admin");
    expect(render(user)).not.toContain('href="/admin"');
    // The Admin link of the open account menu is asserted in top-bar.test.ts.
  });

  it("keeps the nav data consistent: unique hrefs, one area per item, tab = first item", () => {
    const hrefs = NAV_AREAS.flatMap((a) => a.items.map((i) => i.href));
    expect(new Set(hrefs).size).toBe(hrefs.length);
    for (const area of NAV_AREAS) expect(area.items[0]?.href).toBeDefined();
  });

  it("every page route is a nav item, except the ones linked in-screen (MW-265..MW-293)", () => {
    const items = new Set(NAV_AREAS.flatMap((a) => a.items.map((i) => i.href)));
    const unlinked = pageRoutes().filter((r) => !items.has(r) && !EXCLUDED_ROUTES.includes(r));
    // The old settings pages only redirect into the Settings section menu (MW-287, MW-288);
    // the old debts page only redirects into the Debts tab of the budget (MW-279), and the old
    // anomalies and receipt pages into the Unusual transactions tab (MW-277), and the old contract
    // page into the budget sheet (MW-283). The old cycle close page redirects to the budget history.
    expect(unlinked.sort()).toEqual([
      "/anomalies",
      "/budget/funding",
      "/contract",
      "/cycle-close",
      "/debts",
      "/faults",
      "/monitor",
      "/penalties",
      "/receipts/[id]",
      "/schedule/focus",
      "/schedule/sheet",
      "/settings/appearance",
      "/settings/commands",
      "/settings/expressions",
      "/settings/persona",
    ]);
  });

  it("renders the top bar and the content from locale files", () => {
    for (const locale of ["vi", "en"] as const) {
      const html = render(user, locale);
      const dict = locale === "vi" ? vi : en;
      expect(html).toContain("mw-topbar");
      expect(html).toContain(dict["nav.label"]);
      expect(html).toContain("content");
    }
  });

  it("every area and item label exists in both locale files", () => {
    for (const area of NAV_AREAS) {
      expect(en).toHaveProperty([area.labelKey]);
      expect(vi).toHaveProperty([area.labelKey]);
      for (const item of area.items) {
        expect(en).toHaveProperty([item.labelKey]);
        expect(vi).toHaveProperty([item.labelKey]);
      }
    }
  });

  it("every nav item belongs to its area", () => {
    for (const area of NAV_AREAS)
      for (const item of area.items) expect(areaForRoute(item.href)).toBe(area.id);
  });
});

describe("no horizontal scroll at 360 and 1440 px", () => {
  const css = readFileSync(join(appDir, "globals.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  it("clips horizontal overflow on the page and never scrolls the nav sideways", () => {
    expect(css).toMatch(/body\s*{[^}]*overflow-x:\s*clip/);
    expect(css).toMatch(/\.shell\s*{[^}]*max-width:\s*100%/);
    expect(css).not.toMatch(/\.(shell-topbar|mw-topbar)[^{]*{[^}]*overflow-x:\s*(auto|scroll)/);
    expect(css).toMatch(/\.shell-content\s*{[^}]*min-width:\s*0/);
  });
});
