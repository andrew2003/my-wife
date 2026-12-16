import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import en from "../locales/en.json";

const context = { path: "/login", user: null as unknown, unavailable: false };

vi.mock("../lib/request-context", () => ({
  getRequestContext: async () => ({
    locale: "en",
    user: context.user,
    path: context.path,
    signInUnavailable: context.unavailable,
    appearance: { skin: "street", mode: "dark" },
  }),
  getRequestLocale: async () => "en",
}));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`redirect:${to}`);
  },
  usePathname: () => context.path,
}));

const layout = async () => (await import("../app/layout")).default;

describe("signed-out visitor", () => {
  it("is sent to /login from any other path", async () => {
    context.path = "/budget";
    const RootLayout = await layout();
    await expect(RootLayout({ children: null })).rejects.toThrow("redirect:/login");
  });

  it("gets /login without the shell, always in navy, with the cookie mode", async () => {
    context.path = "/login";
    const RootLayout = await layout();
    const { default: LoginPage, generateMetadata } = await import("../app/login/page");
    const children = await LoginPage({
      searchParams: Promise.resolve({ error: "identity.not_allowed" }),
    });
    const html = renderToStaticMarkup(createElement("div", null, await RootLayout({ children })));
    expect(html).toContain('data-skin="navy"');
    expect(html).toContain('data-mode="dark"');
    expect(html).toContain(en["signin.error.not_allowed"]);
    expect(html).not.toContain('class="mw-topbar"');
    expect(html).not.toContain("companion-panel");
    expect((await generateMetadata()).title).toBe(en["signin.page_title"]);
  });

  it("shows the unavailable line when the service cannot be reached", async () => {
    context.path = "/login";
    context.unavailable = true;
    const { default: LoginPage } = await import("../app/login/page");
    const page = await LoginPage({ searchParams: Promise.resolve({}) });
    expect(renderToStaticMarkup(page)).toContain(en["signin.error.unavailable"]);
  });
});
