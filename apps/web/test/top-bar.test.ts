import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi as vitest } from "vitest";
import en from "../locales/en.json";
import vi from "../locales/vi.json";
import { MascotView } from "../components/mascot";
import { AccountMenuPanel } from "../components/account-menu";
import { AppShell } from "../components/app-shell";
import { signOut, accountInitial } from "../lib/account";
import { saveMode, toggledMode } from "../lib/appearance";
import { NAV_TABS, areaForRoute } from "../lib/nav";
import { PALETTES, SKINS, generateTokensCss } from "../lib/theme";
import type { CurrentUser } from "../lib/session";

const user: CurrentUser = {
  id: "11111111-1111-4111-8111-111111111111",
  email: "an@example.com",
  state: "active",
  role: "user",
  locale: "vi",
  lastSeenAt: null,
};
const admin: CurrentUser = { ...user, role: "admin" };

const render = (
  u: CurrentUser,
  locale: "vi" | "en" = "vi",
  mode: "light" | "dark" | "system" = "light",
) =>
  renderToStaticMarkup(h(AppShell, { locale, user: u, mode, children: h("p", null, "content") }));

describe("seven tabs match the canvas", () => {
  it("lists Home, Schedule, Budget, Routines, Messages, To do, Settings in order", () => {
    expect(NAV_TABS.map((t) => t.href)).toEqual([
      "/",
      "/schedule",
      "/budget",
      "/routines",
      "/inbox",
      "/todo",
      "/settings",
    ]);
    const labels = (d: Record<string, string>) => NAV_TABS.map((t) => d[t.labelKey]);
    expect(labels(vi)).toEqual([
      "Trang chủ",
      "Lịch trình",
      "Ngân sách",
      "Thói quen",
      "Tin nhắn",
      "Cần xử lý",
      "Cài đặt",
    ]);
    expect(labels(en)).toEqual([
      "Home",
      "Schedule",
      "Budget",
      "Routines",
      "Messages",
      "To handle",
      "Settings",
    ]);
  });

  it("renders the seven tabs in the top bar and no second navigation", () => {
    const html = render(user);
    const nav = html.slice(html.indexOf("mw-topnav"));
    const positions = NAV_TABS.map((t) => nav.indexOf(`href="${t.href}"`));
    expect(positions.every((p) => p >= 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
    expect(html).not.toContain("bottom-bar");
    expect(html).not.toContain("pill-nav");
  });

  it("marks the tab that owns the path", () => {
    expect(areaForRoute("/")).toBe("home");
    expect(areaForRoute("/inbox")).toBe("messages");
    expect(areaForRoute("/todo")).toBe("todo");
    expect(areaForRoute("/settings/appearance")).toBe("settings");
    expect(areaForRoute("/debts")).toBe("budget");
  });
});

describe("top bar controls", () => {
  it("has the logo link, language group, dark switch and account button", () => {
    for (const locale of ["vi", "en"] as const) {
      const d = locale === "vi" ? vi : en;
      const html = render(user, locale);
      expect(html).toContain("mw-topbar");
      expect(html).toContain(d["topbar.home_label"]);
      expect(html).toContain(d["locale.group"]);
      expect(html).toContain("/locale?lang=vi");
      expect(html).toContain("/locale?lang=en");
      expect(html).toContain(d["topbar.dark_switch"]);
      expect(html).toContain(d["topbar.account"]);
      expect(html).toContain(">A<");
    }
  });

  it("reflects the saved mode on the dark switch", () => {
    const button = (mode: "light" | "dark") =>
      /<button[^>]*aria-label="Switch between[^>]*>/.exec(render(user, "en", mode))?.[0] ?? "";
    expect(button("dark")).toContain('aria-pressed="true"');
    expect(button("light")).toContain('aria-pressed="false"');
  });

  it("keeps the account menu closed until opened", () => {
    expect(render(user)).not.toContain(user.email);
  });
});

describe("account menu", () => {
  const panel = (u: CurrentUser, extra: Record<string, unknown> = {}) =>
    renderToStaticMarkup(
      h(AccountMenuPanel, {
        locale: "en",
        user: u,
        signOutState: "idle",
        onSignOut: () => {},
        ...extra,
      }),
    );

  it("shows the email only, a settings link and sign out", () => {
    const html = panel(user);
    expect(html).toContain(user.email);
    expect(html).toContain('href="/settings"');
    expect(html).toContain(en["topbar.account_settings"]);
    expect(html).toContain(en["topbar.sign_out"]);
    expect(html).not.toContain(en["nav.admin"]);
  });

  it("offers the Admin link to admins only", () => {
    expect(panel(admin)).toContain('href="/admin"');
    expect(panel(user)).not.toContain('href="/admin"');
  });

  it("shows busy and error states for sign out", () => {
    expect(panel(user, { signOutState: "busy" })).toContain('aria-busy="true"');
    expect(panel(user, { signOutState: "failed" })).toContain(en["topbar.sign_out_failed"]);
  });

  it("derives the avatar initial from the email", () => {
    expect(accountInitial("an@example.com")).toBe("A");
    expect(accountInitial("")).toBe("?");
  });
});

describe("sign out", () => {
  it("posts to the gateway sign-out route and succeeds on 204", async () => {
    const f = vitest.fn(
      async (_u: string, _i?: RequestInit) => new Response(null, { status: 204 }),
    );
    expect(await signOut(f)).toBe(true);
    expect(f.mock.calls[0]![0]).toBe("/api/auth/sign-out");
    expect(f.mock.calls[0]![1]?.method).toBe("POST");
  });
  it("reports failure on an error status or a network error", async () => {
    expect(await signOut(async () => new Response(null, { status: 502 }))).toBe(false);
    expect(
      await signOut(async () => {
        throw new Error("down");
      }),
    ).toBe(false);
  });
});

describe("dark switch", () => {
  it("flips light and dark, and system follows the device", () => {
    expect(toggledMode("light", false)).toBe("dark");
    expect(toggledMode("dark", true)).toBe("light");
    expect(toggledMode("system", true)).toBe("light");
    expect(toggledMode("system", false)).toBe("dark");
  });
  it("saves appearance.mode to the settings route", async () => {
    const f = vitest.fn(
      async (_u: string, _i?: RequestInit) => new Response("{}", { status: 200 }),
    );
    expect(await saveMode("dark", f)).toBe(true);
    const init = f.mock.calls[0]![1]!;
    expect(f.mock.calls[0]![0]).toBe("/api/settings");
    expect(init.method).toBe("PUT");
    expect(JSON.parse(String(init.body))).toEqual({ key: "appearance.mode", value: "dark" });
    expect(await saveMode("dark", async () => new Response("{}", { status: 500 }))).toBe(false);
  });
});

describe("tokens for the bar", () => {
  const css = generateTokensCss();
  it("defines the canvas surface tokens for every skin and mode", () => {
    for (const token of ["bar", "chip", "line", "soft", "ok", "ok-bg", "ok-ink"]) {
      expect(css).toContain(`--mw-color-${token}:`);
    }
    for (const skin of SKINS)
      for (const mode of ["light", "dark"] as const) {
        const p = PALETTES[skin][mode];
        for (const v of [p.bar, p.chip, p.line, p.soft, p.ok, p.okBg, p.okInk]) {
          expect(v, `${skin}/${mode}`).toBeTruthy();
        }
      }
  });
  it("keeps control borders and the decorative hairline as two tokens", () => {
    expect(css).toContain("--mw-color-border:");
    expect(css).toContain("--mw-color-line:");
  });
});

describe("pages the tabs lead to", () => {
  it("has a page for every tab", () => {
    for (const tab of NAV_TABS) {
      const dir = tab.href === "/" ? "" : tab.href;
      expect(existsSync(join(import.meta.dirname, "..", "app", dir, "page.tsx")), tab.href).toBe(
        true,
      );
    }
  });
});

describe("top bar stylesheet", () => {
  const css = readFileSync(join(import.meta.dirname, "..", "app", "topbar.css"), "utf8").replace(
    /\/\*[\s\S]*?\*\//g,
    "",
  );
  it("moves the tabs to their own scrolling row at 1100 px", () => {
    expect(css).toMatch(/@media \(max-width: 1100px\)/);
    expect(css).toMatch(/\.mw-topnav\s*{[^}]*overflow-x:\s*auto/);
  });
  it("keeps every control at least the touch size", () => {
    expect(css).toMatch(/min-height:\s*var\(--mw-touch-min\)/);
  });
});

describe("logo art that fails to load", () => {
  const props = { artKey: "logo", size: "small", alt: "", available: true } as const;
  it("draws the picture while the file loads and the fallback after an error", () => {
    expect(renderToStaticMarkup(h(MascotView, { ...props, failed: false }))).toContain("<img");
    const html = renderToStaticMarkup(h(MascotView, { ...props, failed: true }));
    expect(html).toContain("fallback-art");
    expect(html).not.toContain("<img");
  });
  it("wires the image error to the fallback", () => {
    const view = MascotView({ ...props, failed: false, onError: () => {} });
    expect(JSON.stringify(view)).toBeTruthy();
    expect(
      readFileSync(join(import.meta.dirname, "..", "components", "mascot.tsx"), "utf8"),
    ).toContain("setFailed(true)");
  });
});
