import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { fetchContractSigned } from "../lib/session";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../locales/en.json";
import vi_ from "../locales/vi.json";
import { SignInButtonView } from "../components/sign-in-button";
import { SignInPage } from "../components/sign-in-page";
import { config, middleware } from "../middleware";
import { modeCookie } from "../lib/appearance";
import { serveArt } from "../lib/art-serve";
import { guardRedirect, PATH_HEADER } from "../lib/auth-guard";
import { signInErrorKey } from "../lib/sign-in";
import { fetchSession, type CurrentUser } from "../lib/session";

const active: CurrentUser = {
  id: "11111111-1111-4111-8111-111111111111",
  email: "an@example.test",
  state: "active",
  role: "user",
  locale: "vi",
  lastSeenAt: null,
};

const request = { cookie: undefined as string | undefined, path: "/login" };
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) =>
      name === "mw_session" && request.cookie ? { value: request.cookie } : undefined,
  }),
  headers: async () => new Headers({ "x-mw-path": request.path }),
}));

const render = (props: Partial<Parameters<typeof SignInPage>[0]> = {}) =>
  renderToStaticMarkup(
    createElement(SignInPage, {
      locale: "vi",
      mode: "system",
      artAvailable: true,
      errorKey: null,
      ...props,
    }),
  );

const visible = (html: string) =>
  html
    .replace(/<[^>]*>/g, "\n")
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);

describe("sign-in screen", () => {
  it.each([
    ["vi", vi_],
    ["en", en],
  ] as const)("shows exactly the artboard texts in order (%s)", (locale, t) => {
    expect(visible(render({ locale }))).toEqual([
      t["app.name"],
      t["signin.signed_out"],
      "VI",
      "EN",
      t["signin.bubble"],
      t["signin.title"],
      t["signin.intro"],
      t["signin.google"],
    ]);
  });

  it("uses the artboard wording", () => {
    expect(vi_["signin.google"]).toBe("Đăng nhập bằng Gmail");
    expect(en["signin.google"]).toBe("Sign in with Gmail");
    expect(vi_["signin.intro"]).toBe("Anh dùng tài khoản Gmail của mình để vào My Wife nha.");
    expect(en["signin.intro"]).toBe("Use your Gmail account to enter My Wife.");
    expect(vi_["signin.bubble"]).toBe("Anh về rồi à? Đăng nhập để mình bắt đầu ngày mới nha.");
    expect(en["signin.bubble"]).toBe("You are back? Sign in and let us start the day.");
    expect(vi_["signin.signed_out"]).toBe("Chưa đăng nhập");
    expect(en["signin.signed_out"]).toBe("Not signed in");
    expect(vi_["signin.page_title"]).toBe("My Wife, đăng nhập");
    expect(en["signin.page_title"]).toBe("My Wife, sign in");
  });

  it("links to the Google start route and has the language and dark switches", () => {
    const html = render();
    expect(html).toContain('href="/api/auth/google"');
    expect(html).toContain(`role="group" aria-label="${vi_["locale.group"]}"`);
    expect(html).toContain("/locale?lang=en");
    expect(html).toContain(`aria-label="${vi_["topbar.dark_switch"]}"`);
    expect(html).not.toContain('role="alert"');
    expect(html).not.toContain("<nav");
  });

  it("asks for the navy logo and character in the mode of the cookie", () => {
    const dark = render({ mode: "dark" });
    expect(dark).toContain("/art/logo?size=small&amp;mode=dark");
    expect(dark).toContain("/art/dress-full?size=large&amp;mode=dark");
    expect(dark).toContain('aria-label="Đổi giao diện sáng tối" aria-pressed="true"');
    expect(render({ mode: "light" })).toContain('src="/art/dress-full?size=large"');
    expect(render()).toContain("prefers-color-scheme: dark");
  });

  it("puts one alert line between the paragraph and the button", () => {
    const html = render({ errorKey: "signin.error.not_allowed" });
    expect(html.match(/role="alert"/g)).toHaveLength(1);
    const alert = html.indexOf('role="alert"');
    expect(alert).toBeGreaterThan(html.indexOf(vi_["signin.intro"]));
    expect(alert).toBeLessThan(html.indexOf(vi_["signin.google"]));
    expect(visible(html)).toContain(vi_["signin.error.not_allowed"]);
  });

  it("disables the button with aria-busy while loading, with no new text", () => {
    const view = (busy: boolean) =>
      renderToStaticMarkup(createElement(SignInButtonView, { busy, label: "go" }));
    expect(view(true)).toContain('aria-busy="true"');
    expect(view(true)).toContain('aria-disabled="true"');
    expect(view(false)).not.toContain("aria-busy");
    expect(visible(view(true))).toEqual(["go"]);
  });

  it("removed the invitation line and the magic link in both catalogs", () => {
    for (const catalog of [vi_, en]) {
      for (const key of ["signin.magic_link", "signin.invitation_only", "signin.not_allowed"]) {
        expect(catalog).not.toHaveProperty([key]);
      }
    }
  });
});

describe("sign-in errors", () => {
  it.each([
    [undefined, false, null],
    ["identity.not_allowed", false, "signin.error.not_allowed"],
    ["identity.account_unavailable", false, "signin.error.account_unavailable"],
    ["identity.sign_in_cancelled", false, "signin.error.google"],
    ["identity.sign_in_failed", false, "signin.error.google"],
    ["something.else", false, "signin.error.google"],
    ["", false, "signin.error.google"],
    [["identity.not_allowed", "x"], false, "signin.error.not_allowed"],
    [undefined, true, "signin.error.unavailable"],
    ["identity.not_allowed", true, "signin.error.unavailable"],
  ])("error=%j unavailable=%s gives %s", (param, unavailable, key) => {
    expect(signInErrorKey(param, unavailable)).toBe(key);
    if (key) {
      expect(vi_).toHaveProperty([key]);
      expect(en).toHaveProperty([key]);
    }
  });
});

describe("GET /api/me state", () => {
  const answer = (status: number, body: unknown = {}) =>
    vi.fn(async () => new Response(JSON.stringify(body), { status }));

  it("tells an unreachable or failing service apart from an anonymous visitor", async () => {
    const down = vi.fn(async () => {
      throw new Error("down");
    });
    expect(await fetchSession(undefined, "http://gw", down as never)).toEqual({
      user: null,
      unavailable: true,
    });
    expect((await fetchSession("t", "http://gw", answer(502) as never)).unavailable).toBe(true);
    expect((await fetchSession(undefined, "http://gw", answer(401) as never)).unavailable).toBe(
      false,
    );
    expect(
      (await fetchSession("t", "http://gw", answer(200, { data: { user: active } }) as never)).user,
    ).toEqual(active);
  });

  describe("request context", () => {
    afterEach(() => vi.unstubAllGlobals());

    it("asks the gateway on /login even without a session cookie", async () => {
      request.cookie = undefined;
      request.path = "/login";
      const down = vi.fn(async () => {
        throw new Error("down");
      });
      vi.stubGlobal("fetch", down);
      const { getRequestContext } = await import("../lib/request-context");
      const context = await getRequestContext();
      expect(down).toHaveBeenCalledOnce();
      expect(context).toMatchObject({ user: null, path: "/login", signInUnavailable: true });
    });
  });
});

describe("where a visitor may be", () => {
  it.each([
    ["/", null, "/login"],
    ["/budget", null, "/login"],
    ["/onboarding", null, "/login"],
    ["/login", null, null],
    ["/login", active, "/"],
    ["/login", { ...active, state: "onboarding" as const }, "/onboarding"],
    ["/budget", active, null],
    ["/onboarding", active, "/"],
    ["/onboarding", { ...active, state: "onboarding" as const }, null],
    ["/", { ...active, state: "onboarding" as const }, "/onboarding"],
    ["/budget", { ...active, state: "onboarding" as const }, "/onboarding"],
    [undefined, { ...active, state: "onboarding" as const }, null],
    [undefined, active, null],
  ])("%s", (path, user, target) => {
    expect(guardRedirect(path, user)).toBe(target);
  });

  it.each([
    ["/", null],
    ["/budget", null],
    ["/onboarding", "/"],
    ["/login", "/"],
  ])(
    "treats a signed account still in setup like an active one while setup is interim: %s",
    (path, target) => {
      const user = { ...active, state: "onboarding" as const };
      expect(guardRedirect(path, user, true)).toBe(target);
    },
  );

  it.each([
    ["done", 200, true],
    ["pending", 200, false],
    ["done", 502, false],
  ])("reads the signed contract from progress (%s, %i)", async (status, code, expected) => {
    const calls: string[] = [];
    const doFetch = async (url: string) => {
      calls.push(url);
      const items = [{ step: "sign_contract", status, checked: false, required: true }];
      const data = { state: "onboarding", items, resumeStep: null, missing: [] };
      return new Response(JSON.stringify({ ok: true, data }), { status: code });
    };
    expect(await fetchContractSigned("t", "http://gw", doFetch)).toBe(expected);
    expect(calls).toEqual(["http://gw/api/onboarding/progress"]);
  });

  it("the middleware passes the path on and overrides a client header", () => {
    const res = middleware(
      new NextRequest("http://web/budget?x=1", { headers: { [PATH_HEADER]: "/login" } }),
    );
    expect(res.headers.get(`x-middleware-request-${PATH_HEADER}`)).toBe("/budget");
  });

  it("the middleware leaves the API proxy and static routes alone", () => {
    const pattern = new RegExp(`^${config.matcher[0]}$`);
    for (const path of ["/", "/login", "/budget", "/schedule/timetable"]) {
      expect(pattern.test(path), path).toBe(true);
    }
    for (const path of ["/api/auth/google", "/_next/static/a.js", "/art/logo", "/locale"]) {
      expect(pattern.test(path), path).toBe(false);
    }
  });
});

describe("public art on the sign-in screen", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "mw-signin-art-"));
    for (const name of ["logo", "dress-full", "dress-full-dark", "dress-head", "logo-512"]) {
      writeFileSync(join(dir, `${name}.png`), name);
    }
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const serve = (key: string, query = "") =>
    serveArt(new Request("http://x/art/k"), key, new URLSearchParams(query), {
      dir,
      fetchUser: async () => null,
    });

  it("serves the logo and the navy character without a session", async () => {
    expect((await serve("logo")).status).toBe(200);
    expect(await (await serve("dress-full", "mode=dark")).text()).toBe("dress-full-dark");
    expect((await serve("dress-full-dark")).status).toBe(200);
    expect((await serve("dress-full", "size=huge")).status).toBe(400);
  });

  it("keeps every other key behind the session", async () => {
    for (const key of ["dress-head", "logo-512", "nope", "Logo", "../logo"]) {
      expect((await serve(key)).status, key).toBe(401);
    }
  });
});

describe("dark switch without a session", () => {
  it("writes only the mode cookie, never the skin", () => {
    expect(modeCookie("dark", false)).toMatch(/^mw_mode=dark; path=\/;/);
    expect(modeCookie("light", true)).toContain("; secure");
    expect(modeCookie("dark", false)).not.toContain("mw_skin");
  });
});
