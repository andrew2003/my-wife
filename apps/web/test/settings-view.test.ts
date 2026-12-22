import { readFileSync } from "node:fs";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi as vitest } from "vitest";
import { SettingsView, type SettingsViewProps } from "../components/settings-view";
import { companionArtKey, fixedRemarkKey } from "../lib/companion";
import { NAV_AREAS, NAV_ITEMS, areaForRoute } from "../lib/nav";
import { parseLookValues, SETTINGS_SECTIONS } from "../lib/settings-look";
import en from "../locales/en.json";
import vi from "../locales/vi.json";

const noop = () => undefined;
const actions = {
  onSection: noop,
  onRefresh: noop,
  onRetry: noop,
  onPickSkin: noop,
  onToggleTerm: noop,
  onRemoveTerm: noop,
  onStartEdit: noop,
  onDraft: noop,
  onSaveTerm: noop,
  onCancelTerm: noop,
  onStrictnessInput: noop,
  onStrictnessCommit: noop,
  onPickSet: noop,
  onPickExpression: noop,
};
const base: SettingsViewProps = {
  locale: "en",
  section: "look",
  status: "ready",
  look: parseLookValues({}),
  failed: new Set(),
  edit: null,
  artAvailable: true,
  mode: "light",
  actions,
};
const render = (over: Partial<SettingsViewProps> = {}) =>
  renderToStaticMarkup(h(SettingsView, { ...base, ...over }));

describe("section menu", () => {
  it("is a nav named Settings sections with the h1 and nine buttons in order", () => {
    const html = render();
    expect(html).toContain(`<nav aria-label="${en["settings.menu.label"]}"`);
    expect(html).toContain(`<h1 class="settings-title">${en["settings.title"]}</h1>`);
    const positions = SETTINGS_SECTIONS.map((id) =>
      html.indexOf(en[`settings.section.${id}` as const]),
    );
    expect(positions.every((p) => p > 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
    expect(html.match(/settings-menu-item/g)).toHaveLength(9);
  });
  it("marks only the open section with aria-current=page", () => {
    for (const id of SETTINGS_SECTIONS) {
      const html = render({ section: id });
      expect(html.match(/aria-current="page"/g)).toHaveLength(1);
      expect(html).toMatch(
        new RegExp(`aria-current="page"[^>]*>${en[`settings.section.${id}` as const]}<`),
      );
    }
  });
  it("shows the coming-soon text in a card for a section that is not built yet", () => {
    for (const id of ["privacy"] as const) {
      const html = render({ section: id });
      expect(html).toContain(en["settings.coming_soon"]);
      expect(html).toContain('class="settings-card"');
    }
    expect(render({ section: "look" })).not.toContain(en["settings.coming_soon"]);
  });
});

describe("model and channels sections", () => {
  it.each(["model", "channels"] as const)("shows the %s node it is given", (id) => {
    const node = h("p", { id: "slot-body" }, "slot here");
    const html = render({ section: id, status: "loading", [id]: node });
    expect(html).toContain("slot here");
    expect(html).not.toContain(en["settings.coming_soon"]);
  });
});

describe("chat commands section", () => {
  it("shows the node it is given and no coming-soon text, without waiting for the look values", () => {
    const html = render({
      section: "cmd",
      status: "loading",
      commands: h("p", { id: "cmd-body" }, "commands here"),
    });
    expect(html).toContain("commands here");
    expect(html).not.toContain(en["settings.coming_soon"]);
  });
});

describe("look section", () => {
  it("shows four skin cards with the selected one pressed, and no mode control", () => {
    const html = render({ look: { ...base.look, skin: "hanfu" } });
    for (const skin of ["navy", "hanfu", "silver", "street"] as const)
      expect(html).toContain(en[`settings.skin.${skin}` as const]);
    expect(html.match(/class="settings-skin"[^>]*aria-pressed="true"/g)).toHaveLength(1);
    expect(html).toMatch(/aria-pressed="true"[^>]*>(?:(?!<button).)*Hanfu/);
    for (const art of ["dress-full", "hanfu-full", "silver-full", "street-full"])
      expect(html).toContain(`/art/${art}?size=medium`);
    expect(html).not.toContain("mode=dark");
    expect(html).toContain(en["settings.look.mode_note"]);
    expect(html).not.toContain('role="group"');
  });
  it("shows the three groups with toggle, edit and delete on each term", () => {
    const html = render();
    expect(html).toContain(en["settings.persona.hint"]);
    for (const field of ["address_user", "self_reference", "wife_label"])
      expect(html).toContain(en[`settings.persona.group.${field}` as keyof typeof en]);
    expect(html).toContain('aria-label="Edit"');
    expect(html).toContain('aria-label="Delete"');
    expect(html).toContain(">+ Add<");
    expect(html).toMatch(/aria-pressed="true"[^>]*>honey</);
    expect(html).toMatch(/aria-pressed="false"[^>]*>hubby</);
  });
  it("opens one inline edit row with a hidden label, placeholder, Save and Cancel", () => {
    const html = render({ edit: { field: "address_user", index: -1, draft: "" } });
    expect(html.match(/class="settings-edit"/g)).toHaveLength(1);
    expect(html).toContain("Form of address</span>");
    expect(html).toContain('placeholder="Enter a form of address"');
    expect(html).toContain('maxLength="40"');
    expect(html).toContain(">Save<");
    expect(html).toContain(">Cancel<");
  });
  it("shows only + Add for a group without terms", () => {
    const look = parseLookValues({
      "persona.self_reference": { vi: [{ text: "em", enabled: true }], en: [] },
    });
    const html = render({ look });
    const group = html.split("settings-group-title")[2] ?? "";
    expect(group).not.toContain("settings-term-toggle");
    expect(group).toContain(">+ Add<");
  });
  it("shows the strictness value and name, the range and its end labels", () => {
    const html = render();
    expect(html).toContain("3 / 5 · Balanced");
    expect(html).toContain("Strictness</span>");
    expect(html).toMatch(/type="range"[^>]*min="1"[^>]*max="5"/);
    expect(html).toContain(">Sweet<");
    expect(html).toContain(">Strict<");
    expect(render({ look: { ...base.look, strictness: 5 } })).toContain("5 / 5 · Very strict");
    expect(render({ locale: "vi", look: { ...base.look, strictness: 1 } })).toContain(
      "1 / 5 · Rất ngọt ngào",
    );
  });
});

describe("expressions section", () => {
  const html = () => render({ section: "expr" });
  it("shows the heading, help text and three set chips with the active one pressed", () => {
    const out = html();
    expect(out).toContain(en["settings.expr.help"]);
    for (const name of ["Chibi", "Blue hair", "Silver hair"]) expect(out).toContain(`>${name}<`);
    expect(out.match(/class="settings-set"[^>]*aria-pressed="true"/g)).toHaveLength(1);
  });
  it("has one list with its own scroll area, 520 px high, focusable and named", () => {
    const out = html();
    expect(out).toContain('tabindex="0"');
    expect(out).toContain('aria-label="Situations, scroll to see more"');
    expect(out).toContain("max-height:520px");
  });
  it("has seven rows with a picture, title, note and a labelled select of seven options", () => {
    const out = html();
    expect(out.match(/class="settings-expr-row"/g)).toHaveLength(7);
    for (const title of [
      "Greeting",
      "You finished a task",
      "You praised me",
      "There is news",
      "Needs your answer",
      "A fault or a penalty",
      "Bedtime",
    ])
      expect(out).toContain(`>${title}<`);
    expect(out.match(/<select/g)).toHaveLength(7);
    expect(out.match(/<label class="settings-expr-select">Expression<select/g)).toHaveLength(7);
    expect(out).toContain(">Joyful<");
    expect(out).toContain(">Sleepy<");
    expect(out).toContain("/art/chibi-greet?size=small");
    expect(out).toContain("/art/chibi-sleep?size=small");
  });
  it("uses the art of the chosen set", () => {
    const out = render({ section: "expr", look: { ...base.look, expressionSet: "blue_face" } });
    expect(out).toContain("/art/blue-face-joy?size=small");
  });
  it("speaks Vietnamese when the locale is vi", () => {
    const out = render({ section: "expr", locale: "vi" });
    for (const word of ["Chào", "Vui", "Thương", "Ngạc nhiên", "Thắc mắc", "Dỗi", "Buồn ngủ"])
      expect(out).toContain(`>${word}<`);
  });
});

describe("states", () => {
  it("shows a loading skeleton and an error with a retry, keeping the menu", () => {
    const loading = render({ status: "loading" });
    expect(loading).toContain("mw-skeleton");
    expect(loading).toContain(en["settings.menu.label"]);
    const error = render({ status: "error" });
    expect(error).toContain('role="alert"');
    expect(error).toContain(en["settings.error"]);
    expect(error).toContain(en["settings.retry"]);
  });
  it("shows one alert line with Try again under the heading of a card that failed to save", () => {
    const html = render({ failed: new Set(["skin"]) });
    expect(html.match(/class="settings-alert"/g)).toHaveLength(1);
    expect(html).toContain(en["settings.save_failed"]);
    const heading = html.indexOf('id="settings-skin-title"');
    const alert = html.indexOf('class="settings-alert"');
    expect(alert).toBeGreaterThan(heading);
    expect(alert).toBeLessThan(html.indexOf('class="settings-skins"'));
  });
  it("has no alert without a failure", () => {
    expect(render()).not.toContain("settings-alert");
  });
});

describe("wiring", () => {
  it("removes the four old nav entries but keeps the redirecting routes in the area", () => {
    const hrefs = NAV_ITEMS.map((i) => i.href);
    for (const old of [
      "/settings/appearance",
      "/settings/persona",
      "/settings/expressions",
      "/settings/commands",
    ]) {
      expect(hrefs).not.toContain(old);
      expect(areaForRoute(old)).toBe("settings");
    }
    expect(NAV_AREAS.find((a) => a.id === "settings")?.items[0]?.href).toBe("/settings");
  });
  it("redirects each old page to its section", async () => {
    const redirect = vitest.fn((url: string) => {
      throw new Error(`redirect:${url}`);
    });
    vitest.doMock("next/navigation", () => ({ redirect }));
    const pages = [
      [() => import("../app/settings/appearance/page"), "look"],
      [() => import("../app/settings/persona/page"), "look"],
      [() => import("../app/settings/expressions/page"), "expr"],
      [() => import("../app/settings/commands/page"), "cmd"],
    ] as const;
    for (const [load, section] of pages) {
      const mod = await load();
      expect(() => mod.default()).toThrow(`redirect:/settings?section=${section}`);
    }
    vitest.doUnmock("next/navigation");
  });
  it("shows a fixed locale sentence in the bubble of Settings, in both languages", () => {
    expect(fixedRemarkKey("settings")).toBe("settings.companion");
    expect(fixedRemarkKey("budget")).toBeNull();
    expect(en["settings.companion"]).toBe(
      "Call me whatever you like, just add it here. I will mix them so it sounds natural.",
    );
    expect(vi["settings.companion"]).toContain("Em sẽ dùng xen kẽ cho tự nhiên.");
    expect(companionArtKey("navy")).toBe("dress-full");
  });
  it("has no sideways scroll rules and wraps the menu below 1100 px", () => {
    const css = readFileSync(new URL("../app/settings.css", import.meta.url), "utf8");
    expect(css).toMatch(/@media \(max-width: 1099px\)[^{]*{\s*\.settings-menu[^}]*flex-wrap: wrap/);
    expect(css).toMatch(/\.settings-main\s*{[^}]*max-width: 800px/);
    expect(css).toMatch(/\.settings-menu\s*{[^}]*max-width: 240px/);
    expect(css).not.toMatch(/overflow-x:\s*scroll/);
  });
  it("has every settings key in both locales", () => {
    const keys = Object.keys(en).filter((k) => k.startsWith("settings."));
    expect(keys.length).toBeGreaterThan(50);
    for (const key of keys) expect(vi, key).toHaveProperty([key]);
  });
});

describe("memory section", () => {
  it("shows the node it is given and no coming-soon text", () => {
    const html = render({ section: "memory", memory: h("p", null, "MEMORY NODE") });
    expect(html).toContain("MEMORY NODE");
    expect(html).not.toContain(en["settings.coming_soon"]);
  });
});
