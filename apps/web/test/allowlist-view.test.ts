import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { AdminSectionsView } from "../components/admin-sections";
import { AllowlistView, type AllowlistViewProps } from "../components/allowlist-view";
import { initialAllowlistState, type AllowlistState } from "../lib/allowlist";
import { parseAdminSection } from "../lib/allowlist";
import en from "../locales/en.json";
import vi from "../locales/vi.json";

const noop = () => undefined;
const actions = {
  onRefresh: noop,
  onDraft: noop,
  onAdd: noop,
  onToggle: noop,
  onRemove: noop,
  onRetry: noop,
};
const row = (email: string, state: AllowlistState["entries"][number]["state"] = null) => ({
  email,
  addedAt: "2026-11-20T18:00:00.000Z",
  signedIn: state !== null,
  state,
});
const state = (over: Partial<AllowlistState> = {}): AllowlistState => ({
  ...initialAllowlistState,
  status: "ready",
  entries: [row("me@example.test", "active"), row("you@example.test")],
  ...over,
});
const render = (over: Partial<AllowlistState> = {}, props: Partial<AllowlistViewProps> = {}) =>
  renderToStaticMarkup(
    h(AllowlistView, {
      locale: "en",
      state: state(over),
      ownEmail: "me@example.test",
      timeZone: "Asia/Ho_Chi_Minh",
      actions,
      ...props,
    }),
  );
const rowsOf = (html: string) => html.split(/class="(?:mw-locked-row )?allow-row /).slice(1);
const buttons = (html: string) => html.match(/<button[^>]*>/g) ?? [];

describe("allowlist card", () => {
  it("has title, note, labelled email form and a bounded list", () => {
    const html = render();
    expect(html).toContain('class="settings-card"');
    expect(html).toContain(en["admin.section.allowlist"]);
    expect(html).toContain(en["admin.allowlist.note"]);
    expect(html).toContain(en["admin.allowlist.email"]);
    expect(html).toContain('type="email"');
    expect(html).toContain(en["admin.allowlist.add"]);
    expect(html).toContain(`aria-label="${en["admin.allowlist.list_label"]}"`);
    expect(html).toContain("max-height:420px");
    expect(html).not.toContain('role="alert"');
  });
  it("shows email, state chip and the date in the user's time zone", () => {
    const html = render();
    expect(html).toContain("you@example.test");
    expect(html).toContain(en["admin.allowlist.state.none"]);
    expect(html).toContain("Added 21/11/2026");
  });
  it.each([
    ["onboarding", "admin.allowlist.state.onboarding"],
    ["allowed", "admin.allowlist.state.onboarding"],
    ["active", "admin.allowlist.state.active"],
    ["suspended", "admin.allowlist.state.suspended"],
    ["closing", "admin.allowlist.state.closed"],
    ["closed", "admin.allowlist.state.closed"],
  ] as const)("shows the %s chip", (account, key) => {
    expect(render({ entries: [row("x@example.test", account)] })).toContain(en[key]);
  });
  it("gives the own row a You chip and no buttons", () => {
    const [own, other] = rowsOf(render({}, { ownEmail: "Me@Example.test" }));
    expect(own).toContain(en["admin.allowlist.you"]);
    expect(buttons(own as string)).toHaveLength(0);
    expect(buttons(other as string)).toHaveLength(2);
  });
  it("keeps Remove unusable while the row is locked and explains it once open", () => {
    const locked = render();
    expect(locked).not.toContain(en["admin.allowlist.remove_note"]);
    expect(rowsOf(locked)[1]).toMatch(/<button[^>]*disabled=""[^>]*>Remove</);
    const open = render({ open: "you@example.test" });
    expect(open).toContain(en["admin.allowlist.remove_note"]);
    expect(open).toContain(en["memory.row.lock"]);
    expect(rowsOf(open)[1]).not.toMatch(/<button[^>]*disabled=""[^>]*>Remove</);
  });
  it("shows the busy button and disables the others", () => {
    const html = render({
      open: "you@example.test",
      busy: { kind: "remove", email: "you@example.test" },
    });
    expect(html).toMatch(/<button[^>]*aria-busy="true"[^>]*>Remove</);
    for (const button of buttons(html)) expect(button).toContain('disabled=""');
    const adding = render({ busy: { kind: "add", email: "n@example.test" } });
    expect(adding).toMatch(/<button[^>]*aria-busy="true"[^>]*>Add</);
  });
  it("keeps the form usable when the list is empty", () => {
    const html = render({ entries: [] });
    expect(html).toContain(en["admin.allowlist.empty"]);
    expect(html).toContain('type="email"');
  });
  it("has loading, error with retry, forbidden and stale states", () => {
    expect(render({ status: "loading" })).toContain(en["admin.loading"]);
    const error = render({ status: "error" });
    expect(error).toContain(en["admin.error"]);
    expect(error).toContain(en["admin.retry"]);
    expect(render({ status: "forbidden" })).toContain(en["admin.forbidden"]);
    const stale = render({ status: "stale" });
    expect(stale).toContain(en["admin.stale.title"]);
    expect(stale).toContain(en["admin.stale.note"]);
    expect(stale).toContain('href="/api/auth/google"');
    expect(stale).toContain(en["admin.stale.action"]);
    expect(stale).not.toContain(en["admin.retry"]);
    for (const status of ["loading", "error", "forbidden", "stale"] as const) {
      expect(render({ status })).not.toContain('type="email"');
    }
  });
  it.each([
    ["invalid_email", "admin.allowlist.error.invalid_email"],
    ["user_limit_reached", "admin.allowlist.error.user_limit_reached"],
    ["first_admin_protected", "admin.allowlist.error.first_admin_protected"],
    ["allowlist_entry_not_found", "admin.allowlist.error.allowlist_entry_not_found"],
    ["already", "admin.allowlist.already"],
  ] as const)("shows the %s line without a retry", (code, key) => {
    const html = render({ alert: { code } });
    expect(html).toContain('role="alert"');
    expect(html).toContain(en[key]);
    expect(html).not.toContain(en["admin.retry"]);
  });
  it("offers a retry on an unexpected failure", () => {
    const html = render({
      alert: { code: "failed", retry: { kind: "add", email: "n@example.test" } },
    });
    expect(html).toContain(en["admin.allowlist.error.failed"]);
    expect(html).toContain(en["admin.retry"]);
  });
  it("renders in Vietnamese", () => {
    expect(render({}, { locale: "vi" })).toContain(vi["admin.allowlist.note"]);
  });
});

describe("admin section menu", () => {
  const menu = (section: "allowlist" | "system") =>
    renderToStaticMarkup(
      h(AdminSectionsView, { locale: "en", section, children: h("p", null, "body") }),
    );
  it("has two entries and marks the open one", () => {
    const html = menu("allowlist");
    expect(html).toContain(en["admin.title"]);
    expect(html).toContain(`aria-label="${en["admin.menu.label"]}"`);
    expect(html).toContain('href="/admin?section=system"');
    expect(html).toMatch(new RegExp(`aria-current="page"[^>]*>${en["admin.section.allowlist"]}<`));
    expect(menu("system")).toMatch(
      new RegExp(`aria-current="page"[^>]*>${en["admin.section.system"]}<`),
    );
  });
  it("opens the allowlist unless System is asked for", () => {
    expect(parseAdminSection(undefined)).toBe("allowlist");
    expect(parseAdminSection("nope")).toBe("allowlist");
    expect(parseAdminSection("system")).toBe("system");
  });
});

describe("allowlist locales", () => {
  it("has every admin key in both locales", () => {
    const keys = (catalog: object) => Object.keys(catalog).filter((k) => k.startsWith("admin."));
    expect(keys(vi).sort()).toEqual(keys(en).sort());
  });
});
