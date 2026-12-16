import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { CompanionPanelView } from "../components/companion-panel-view";
import { MascotView } from "../components/mascot";
import { LockedRow, MoneyInput, ScrollArea } from "../components/ui";
import { companionArtKey } from "../lib/companion";
import { digitsOnly, formatVnd, parseVnd } from "../lib/money-input";
import en from "../locales/en.json";
import vi from "../locales/vi.json";

const css = readFileSync(join(import.meta.dirname, "..", "app", "ui.css"), "utf8").replace(
  /\/\*[\s\S]*?\*\//g,
  "",
);
function block(selector: string): string {
  const out: string[] = [];
  for (const m of css.matchAll(/([^{}]+){([^{}]*)}/g)) {
    if (
      (m[1] ?? "")
        .split(",")
        .map((s) => s.trim())
        .includes(selector)
    )
      out.push(m[2] ?? "");
  }
  return out.join("\n");
}
const html = (el: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(el);
const noop = () => undefined;

describe("a growing list scrolls inside its own area", () => {
  it("ScrollArea is a focusable, named region with a max height", () => {
    const out = html(
      h(ScrollArea, { label: "Items, scroll to see more", maxHeight: "320px", children: "x" }),
    );
    expect(out).toContain('tabindex="0"');
    expect(out).toContain('role="region"');
    expect(out).toContain('aria-label="Items, scroll to see more"');
    expect(out).toContain("max-height:320px");
  });
  it("scrolls vertically and never sideways", () => {
    const rule = block(".mw-scroll");
    expect(rule).toContain("overflow-y: auto");
    expect(rule).toContain("overflow-x: hidden");
  });
  it("wide tables scroll inside the card", () => {
    expect(block(".mw-table-wrap")).toContain("overflow-x: auto");
    expect(block(".mw-table-wrap")).toContain("max-height: 420px");
  });
  it("tabs wrap instead of scrolling sideways", () => {
    const rule = block(".mw-tablist");
    expect(rule).toContain("flex-wrap: wrap");
    expect(rule).not.toContain("overflow-x: auto");
  });
  it("has a locale hint in both languages", () => {
    expect(en["ui.scroll_hint"]).toContain("{name}");
    expect(vi["ui.scroll_hint"]).toContain("{name}");
  });
});

describe("locked rows", () => {
  const render = (locked: boolean) =>
    html(
      h(LockedRow, {
        locked,
        onToggle: noop,
        onDelete: noop,
        editLabel: "Edit",
        lockLabel: "Lock",
        deleteLabel: "Delete",
        children: h("input", { "aria-label": "Name" }),
      }),
    );
  it("disables every field and the delete button while locked", () => {
    const out = render(true);
    expect(out).toMatch(/<fieldset[^>]*disabled/);
    expect(out).toContain('aria-pressed="false"');
    expect(out).toContain(">Edit<");
    expect(out).toMatch(/<button[^>]*disabled[^>]*>Delete/);
  });
  it("opens with the edit button and offers Lock", () => {
    const out = render(false);
    expect(out).not.toMatch(/<fieldset[^>]*disabled/);
    expect(out).toContain('aria-pressed="true"');
    expect(out).toContain(">Lock<");
    expect(out).not.toMatch(/<button[^>]*disabled[^>]*>Delete/);
  });
  it("has row labels in both languages", () => {
    for (const k of ["ui.row.edit", "ui.row.lock", "ui.row.delete"] as const) {
      expect(en[k]).toBeTruthy();
      expect(vi[k]).toBeTruthy();
    }
  });
});

describe("typed money input", () => {
  it("keeps digits only", () => {
    expect(digitsOnly("2.500a.000 ₫")).toBe("2500000");
    expect(parseVnd("2.500.000")).toBe(2500000);
    expect(parseVnd("")).toBeNull();
    expect(formatVnd(2500000)).toBe("2.500.000 ₫");
  });
  it("renders a numeric text input", () => {
    const out = html(
      h(MoneyInput, { id: "m", label: "Amount (₫)", value: "2500000", onValueChange: noop }),
    );
    expect(out).toContain('inputMode="numeric"');
    expect(out).toContain('type="text"');
  });
});

describe("companion panel", () => {
  it("picks the full-length figure of the active skin", () => {
    expect(companionArtKey("navy")).toBe("dress-full");
    expect(companionArtKey("hanfu")).toBe("hanfu-full");
    expect(companionArtKey("silver")).toBe("silver-full");
    expect(companionArtKey("street")).toBe("street-full");
  });
  it("renders the figure with the skin key and a halo", () => {
    const out = html(
      h(CompanionPanelView, {
        locale: "en",
        status: "ready",
        text: "Hi",
        artAvailable: true,
        skin: "hanfu",
      }),
    );
    expect(out).toContain("hanfu-full");
    expect(out).toContain("companion-halo");
  });
  it("renders the halo as a direct child of the panel, not inside the figure", () => {
    const out = html(
      h(CompanionPanelView, { locale: "en", status: "ready", text: "Hi", artAvailable: true }),
    );
    const figure = out.slice(out.indexOf('class="companion-figure"'));
    expect(figure).not.toContain("companion-halo");
    expect(out.indexOf("companion-halo")).toBeLessThan(out.indexOf("companion-figure"));
  });
  it("insets the page by 14 px, 46 px on desktop, with a 28 px gap and no double padding", () => {
    const css = readFileSync(join(import.meta.dirname, "..", "app", "ui.css"), "utf8");
    expect(css).toMatch(/\.shell-body \{[^}]*column-gap: 28px;[^}]*padding: 0 14px;/s);
    expect(css).toMatch(/min-width: 1100px\) \{\s*\.shell-body \{\s*padding: 0 46px;/);
    expect(css).toMatch(/\.shell-body > \.shell-content \{[^}]*padding: 1rem 0;/s);
  });
  it("themes the dashboard bubble: dark navy in dark mode, white in light, tail at right 34px", () => {
    const css = readFileSync(join(import.meta.dirname, "..", "app", "ui.css"), "utf8");
    const tokens = readFileSync(join(import.meta.dirname, "..", "app", "tokens.css"), "utf8");
    expect(tokens).toContain("--mw-bubble: #141C40;");
    expect(tokens).toContain("--mw-bubble-ink: #F4F6FF;");
    expect(tokens).toContain("--mw-bubble: #FFFFFF;");
    expect(css).toMatch(/\n\.speech-bubble \{[^}]*border-radius: 26px;[^}]*font-size: 15px;/s);
    expect(css).toMatch(/\n\.speech-bubble \{[^}]*0 14px 30px rgb\(11 16 41 \/ 0\.16\)/s);
    expect(css).toMatch(/\.speech-bubble::after \{[^}]*right: 34px;[^}]*var\(--mw-bubble\)/s);
  });
  it("scopes the navy hero bubble to the companion panel", () => {
    const css = readFileSync(join(import.meta.dirname, "..", "app", "ui.css"), "utf8");
    expect(css).toMatch(/\.companion-panel \.speech-bubble \{[^}]*var\(--mw-hero\)/s);
    expect(css).toMatch(/\n\.speech-bubble \{[^}]*background: var\(--mw-bubble\);/s);
  });
  it("uses the canvas fallback sentence in vi", () => {
    expect(vi["companion.fallback"]).toBe("Em ở đây với anh nè.");
    expect(en["companion.fallback"].length).toBeGreaterThan(0);
  });
  it("is 300 px wide on desktop", () => {
    const all = readFileSync(join(import.meta.dirname, "..", "app", "ui.css"), "utf8");
    expect(all).toMatch(/\.companion-panel\s*{[^}]*width:\s*300px/);
  });
});

describe("behaviour", () => {
  it("MoneyInput strips non-digits on change", () => {
    const seen: string[] = [];
    const tree = MoneyInput({
      id: "m",
      label: "Amount",
      value: "",
      onValueChange: (v: string) => seen.push(v),
    }) as unknown as { props: { children: unknown } };
    const input = tree.props.children as { props?: { onChange?: (e: unknown) => void } };
    input?.props?.onChange?.({ target: { value: "2.5a00 ₫" } });
    expect(seen).toEqual(["2500"]);
  });
  it("parseVnd returns null above MAX_SAFE_INTEGER", () => {
    expect(parseVnd(String(Number.MAX_SAFE_INTEGER))).toBe(Number.MAX_SAFE_INTEGER);
    expect(parseVnd("9007199254740993")).toBeNull();
  });
  it("LockedRow starts locked and the Edit button unlocks it", () => {
    let locked = true;
    const render = () =>
      html(
        h(LockedRow, {
          locked,
          onToggle: () => {
            locked = !locked;
          },
          editLabel: "Edit",
          lockLabel: "Lock",
          deleteLabel: "Delete",
          children: h("input"),
        }),
      );
    expect(render()).toMatch(/<fieldset[^>]*disabled/);
    const el = LockedRow({
      locked,
      onToggle: () => {
        locked = !locked;
      },
      editLabel: "Edit",
      lockLabel: "Lock",
      deleteLabel: "Delete",
      children: null,
    }) as unknown as {
      props: {
        children: Array<{ props: { children: Array<{ props: { onClick: () => void } }> } }>;
      };
    };
    el.props.children[1]?.props.children[0]?.props.onClick();
    expect(render()).not.toMatch(/<fieldset[^>]*disabled/);
  });
  it("LockedRow renders Delete only when onDelete is given", () => {
    const out = html(
      h(LockedRow, {
        locked: false,
        onToggle: noop,
        editLabel: "Edit",
        lockLabel: "Lock",
        deleteLabel: "Delete",
        children: null,
      }),
    );
    expect(out).not.toContain("Delete");
  });
});

describe("dark figure follows the site mode", () => {
  const view = (mode: "light" | "dark") =>
    html(
      h(MascotView, {
        artKey: "dress-full",
        size: "large",
        alt: "x",
        available: true,
        mode,
        failed: false,
      }),
    );
  it("requests the dark file directly, with no media-query source", () => {
    expect(view("dark")).toContain("mode=dark");
    expect(view("dark")).not.toContain("<source");
    expect(view("light")).not.toContain("mode=dark");
  });
  it("companion panel passes the mode down", () => {
    const out = html(
      h(CompanionPanelView, {
        locale: "en",
        status: "ready",
        text: "Hi",
        artAvailable: true,
        mode: "dark",
      }),
    );
    expect(out).toContain("mode=dark");
  });
});
