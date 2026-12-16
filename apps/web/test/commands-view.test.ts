import type { CustomCommandInput, SystemCommand } from "@my-wife/contracts";
import { readFileSync } from "node:fs";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { CommandsView, type CommandsViewProps } from "../components/commands-view";
import { EMPTY_DRAFT } from "../lib/commands";
import en from "../locales/en.json";
import vi from "../locales/vi.json";

const noop = () => undefined;
const actions = {
  onRefresh: noop,
  onToggleForm: noop,
  onPickKind: noop,
  onName: noop,
  onBody: noop,
  onSave: noop,
  onCancel: noop,
  onToggle: noop,
  onEdit: noop,
  onDelete: noop,
  onRetry: noop,
  onTry: noop,
};

const system: SystemCommand[] = [
  {
    id: "help",
    name: "help",
    aliases: ["tro_giup"],
    descriptionKey: "commands.desc.help",
    enabled: true,
    group: "control",
  },
  {
    id: "today",
    name: "today",
    aliases: ["hom_nay"],
    descriptionKey: "commands.desc.today",
    enabled: true,
    group: "summary",
  },
];
const hop: CustomCommandInput = {
  kind: "prompt",
  name: "hop",
  aliases: [],
  description: { vi: "Tóm tắt cuộc họp này: {text}", en: "Summarise this meeting: {text}" },
  enabled: true,
  template: "Tóm tắt cuộc họp này: {text}",
};

const base: CommandsViewProps = {
  locale: "en",
  status: "ready",
  custom: [hop],
  system,
  form: null,
  alert: null,
  busy: false,
  tryText: "",
  actions,
};
const render = (over: Partial<CommandsViewProps> = {}) =>
  renderToStaticMarkup(h(CommandsView, { ...base, ...over }));

describe("commands section", () => {
  it("shows three cards in canvas order", () => {
    const html = render();
    const at = ["commands.custom.title", "commands.system.title", "commands.try.title"].map((k) =>
      html.indexOf(en[k as keyof typeof en]),
    );
    expect(at.every((p) => p > 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
  });

  it("lists own commands with a switch, name, kind chip, body, Edit and Delete", () => {
    const html = render();
    expect(html).toContain('role="switch"');
    expect(html).toContain('aria-checked="true"');
    expect(html).toContain(`aria-label="${en["commands.switch_label"]} hop"`);
    expect(html).toContain("/hop");
    expect(html).toContain(en["commands.kind.prompt"]);
    expect(html).toContain("Summarise this meeting: {text}");
    expect(html).toContain(`>${en["commands.action.edit"]}<`);
    expect(html).toContain(`>${en["commands.action.delete"]}<`);
  });

  it("shows the description of the locale in a row, not the template", () => {
    expect(render()).toContain("Summarise this meeting: {text}");
    expect(render({ locale: "vi" })).toContain("Tóm tắt cuộc họp này: {text}");
  });

  it("shows a switched off command with aria-checked false", () => {
    expect(render({ custom: [{ ...hop, enabled: false }] })).toContain('aria-checked="false"');
  });

  it("shows the empty text when there are no own commands", () => {
    expect(render({ custom: [] })).toContain(en["commands.empty"]);
    expect(render()).not.toContain(en["commands.empty"]);
  });

  it("lists system commands read-only: name, alias, description, group, no switch", () => {
    const html = render({ custom: [] });
    expect(html).toContain("/help");
    expect(html).toContain("/tro_giup");
    expect(html).toContain(en["commands.desc.help"]);
    expect(html).toContain(en["commands.group.control"]);
    expect(html).toContain(en["commands.group.summary"]);
    expect(html).toContain(en["commands.system.always_on"]);
    expect(html).not.toContain('role="switch"');
  });

  it("puts each list in its own scroll area", () => {
    const html = render();
    expect(html).toContain(`aria-label="${en["commands.custom.list_label"]}"`);
    expect(html).toContain(`aria-label="${en["commands.system.list_label"]}"`);
  });

  it("keeps the form closed until it is opened, and the toggle says which", () => {
    const closed = render();
    expect(closed).toContain('aria-expanded="false"');
    expect(closed).toContain(en["commands.add.open"]);
    expect(closed).not.toContain(en["commands.add.step1"]);
    const open = render({ form: EMPTY_DRAFT });
    expect(open).toContain('aria-expanded="true"');
    expect(open).toContain(`>${en["commands.add.close"]}<`);
  });
});

describe("the two-step form", () => {
  const open = (over: Partial<CommandsViewProps> = {}) =>
    render({ form: { ...EMPTY_DRAFT, name: "x", body: "Do {text}" }, ...over });

  it("shows step 1 as three kind cards in a radio group, step 2 as name and body", () => {
    const html = open();
    expect(html).toContain(en["commands.add.title"]);
    expect(html).toContain(en["commands.add.step1"]);
    expect(html).toContain('role="radiogroup"');
    expect(html.match(/role="radio"/g)).toHaveLength(3);
    for (const kind of ["prompt", "mood", "shortcut"]) {
      expect(html).toContain(en[`commands.kind.${kind}` as keyof typeof en]);
      expect(html).toContain(en[`commands.kind.${kind}.what` as keyof typeof en]);
      expect(html).toContain(en[`commands.kind.${kind}.example` as keyof typeof en]);
    }
    expect(html).toContain(en["commands.add.step2"]);
    expect(html).toContain(en["commands.field.name"]);
    expect(html).toContain(en["commands.body.prompt.label"]);
  });

  it("marks only the chosen kind", () => {
    const html = open({ form: { ...EMPTY_DRAFT, kind: "mood" } });
    expect(html.match(/aria-checked="true"/g)).toHaveLength(2); // the kind + the own command switch
    expect(html).toContain(en["commands.body.mood.label"]);
  });

  it("titles an edit with the old name", () => {
    const html = open({ form: { ...EMPTY_DRAFT, name: "hop", orig: "hop", body: "Do {text}" } });
    expect(html).toContain(en["commands.edit.title"].replace("{name}", "hop"));
  });

  it("previews the use, in each kind, with the draft filled in", () => {
    const form = { ...EMPTY_DRAFT, name: "hop", body: "Do {text}" };
    expect(open({ form: EMPTY_DRAFT })).toContain(en["commands.preview.empty"]);
    expect(open({ form })).toContain("I send the AI this request: Do content");
    const mood = open({ form: { ...form, kind: "mood", body: "joy" } });
    expect(mood).toContain("I understand you are feeling Joyful");
    expect(mood).not.toContain("feeling joy");
    expect(render({ locale: "vi", form: { ...form, kind: "mood", body: "joy" } })).toContain(
      "em hiểu anh đang Vui",
    );
    expect(open({ form: { ...form, kind: "shortcut", body: "/quiet 13:30" } })).toContain(
      "I run the command /quiet 13:30",
    );
  });

  it("enables Save only when the draft is ready, else shows why", () => {
    const ready = open();
    expect(ready).toContain(en["commands.add.save"]);
    expect(ready).not.toContain(en["commands.add.wait"]);
    const empty = open({ form: EMPTY_DRAFT });
    expect(empty).toContain('aria-disabled="true"');
    expect(empty).toContain(en["commands.add.wait"]);
    const taken = open({ form: { ...EMPTY_DRAFT, name: "today", body: "Do {text}" } });
    expect(taken).toContain(en["commands.add.taken"].replace("{name}", "today"));
  });

  it("keeps the canvas label and placeholder of the mood body", () => {
    expect(vi["commands.body.mood.label"]).toBe("Tâm trạng và biểu cảm đi kèm");
    expect(vi["commands.body.mood.placeholder"]).toBe("Ví dụ: hào hứng, biểu cảm Vui");
    expect(en["commands.body.mood.label"]).toBe("Mood and the expression that goes with it");
    expect(en["commands.body.mood.placeholder"]).toBe("Example: excited, Joyful expression");
  });

  it("has a Cancel button", () => {
    expect(open()).toContain(`>${en["commands.add.cancel"]}<`);
  });
});

describe("states", () => {
  it("shows a loading skeleton and an error with retry", () => {
    expect(render({ status: "loading" })).toContain(en["commands.loading"]);
    const err = render({ status: "error" });
    expect(err).toContain(en["commands.error"]);
    expect(err).toContain(en["commands.retry"]);
  });

  it("shows an alert line with Try again under the own commands heading when a write fails", () => {
    const html = render({ alert: "duplicate_name" });
    expect(html).toContain('role="alert"');
    expect(html).toContain(en["commands.error.duplicate_name"]);
    expect(html).toContain(en["settings.retry"]);
    expect(render({ alert: "failed" })).toContain(en["commands.save_failed"]);
    expect(render()).not.toContain('role="alert"');
  });
});

describe("try a command", () => {
  it("shows each answer", () => {
    expect(render()).toContain(en["commands.try.empty"]);
    expect(render({ tryText: "hello" })).toContain(en["commands.try.plain"]);
    expect(render({ tryText: "/nope" })).toContain(en["commands.try.unknown"]);
    expect(render({ tryText: "/today" })).toContain(
      `I understand this as the command /today: ${en["commands.desc.today"]}`,
    );
    expect(render({ tryText: "/hop", custom: [{ ...hop, enabled: false }] })).toContain(
      "Command /hop is switched off, so I ignore it.",
    );
  });

  it("speaks Vietnamese when asked", () => {
    expect(render({ locale: "vi", tryText: "/today" })).toContain(
      `Em hiểu đây là lệnh /today: ${vi["commands.desc.today"]}`,
    );
  });
});

describe("styles", () => {
  const read = (file: string) => readFileSync(new URL(`../app/${file}`, import.meta.url), "utf8");
  it("uses a white knob token and the late-ink token for Delete", () => {
    const css = read("settings.css");
    expect(css).toMatch(/\.cmd-switch-thumb\s*{[^}]*var\(--mw-color-knob\)/);
    expect(css).toMatch(/\.cmd-delete\s*{[^}]*var\(--mw-late-ink\)/);
    const tokens = read("tokens.css");
    expect(tokens).toContain("--mw-late-ink: #9A3D0B;");
    expect(tokens).toContain("--mw-late-ink: #FFB38A;");
    expect(tokens).toMatch(/--mw-color-knob: #FFFFFF;/);
  });
  it("lets the system card head wrap on a phone", () => {
    expect(read("settings.css")).toMatch(
      /\.settings-card-head\.cmd-system-head\s*{[^}]*flex-wrap: wrap/,
    );
  });
});
