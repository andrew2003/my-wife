import type { CustomCommandInput, SystemCommand } from "@my-wife/contracts";
import { describe, expect, it } from "vitest";
import {
  bodyOf,
  createCustom,
  deleteCustom,
  draftFromCustom,
  draftToInput,
  EMPTY_DRAFT,
  isReady,
  loadCommands,
  nameTaken,
  normalizeName,
  replaceCustom,
  rowText,
  tryCommand,
} from "../lib/commands";
import en from "../locales/en.json";
import vi from "../locales/vi.json";

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const system: SystemCommand[] = [
  {
    id: "quiet",
    name: "quiet",
    aliases: ["yen_lang"],
    descriptionKey: "commands.desc.quiet",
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

const prompt: CustomCommandInput = {
  kind: "prompt",
  name: "hop",
  aliases: ["h"],
  description: { vi: "Tóm tắt {text}", en: "Summarise {text}" },
  enabled: false,
  template: "Summarise {text}",
};

describe("loadCommands", () => {
  const routes = (custom: unknown, sys: unknown) =>
    (async (url: string) =>
      url === "/api/ai/commands/custom"
        ? custom
        : url === "/api/ai/commands/system"
          ? sys
          : json(404, {})) as never;

  it("reads the own commands and the system commands from the two ai routes", async () => {
    const f = routes(
      json(200, { ok: true, data: { custom: [prompt] } }),
      json(200, { ok: true, data: { commands: system } }),
    );
    expect(await loadCommands(f)).toEqual({ status: "ready", custom: [prompt], system });
  });

  it("reports an error when a read fails or the reply does not match the contract", async () => {
    const ok = json(200, { ok: true, data: { custom: [] } });
    expect((await loadCommands(routes(ok, json(500, { ok: false, error: "x" })))).status).toBe(
      "error",
    );
    expect(
      (await loadCommands(routes(json(200, { ok: true, data: { custom: [{}] } }), ok))).status,
    ).toBe("error");
    expect((await loadCommands((async () => Promise.reject(new Error("x"))) as never)).status).toBe(
      "error",
    );
  });
});

describe("writes", () => {
  it("creates with POST, replaces with PUT on the old name, deletes with DELETE", async () => {
    const calls: Array<[string, string | undefined, unknown]> = [];
    const f = (async (url: string, init?: RequestInit) => {
      calls.push([url, init?.method, init?.body ? JSON.parse(String(init.body)) : undefined]);
      return json(200, { ok: true, data: {} });
    }) as never;
    expect(await createCustom(prompt, f)).toEqual({ ok: true });
    expect(await replaceCustom("old", prompt, f)).toEqual({ ok: true });
    expect(await deleteCustom("a b", f)).toEqual({ ok: true });
    expect(calls).toEqual([
      ["/api/ai/commands/custom", "POST", prompt],
      ["/api/ai/commands/custom/old", "PUT", prompt],
      ["/api/ai/commands/custom/a%20b", "DELETE", undefined],
    ]);
  });

  it("returns the refusal code of the route, or failed for anything else", async () => {
    for (const code of [
      "duplicate_name",
      "too_many_custom",
      "unknown_target",
      "shortcut_loop",
    ] as const) {
      const f = (async () => json(422, { ok: false, error: code })) as never;
      expect(await createCustom(prompt, f)).toEqual({ ok: false, error: code });
    }
    expect(
      await deleteCustom("x", (async () => json(404, { ok: false, error: "not_found" })) as never),
    ).toEqual({
      ok: false,
      error: "not_found",
    });
    expect(await createCustom(prompt, (async () => json(500, "boom")) as never)).toEqual({
      ok: false,
      error: "failed",
    });
    expect(
      await createCustom(prompt, (async () => Promise.reject(new Error("x"))) as never),
    ).toEqual({
      ok: false,
      error: "failed",
    });
  });
});

describe("the form draft", () => {
  it("keeps only lowercase letters, digits and underscores, at most 32", () => {
    expect(normalizeName("/Hop Mới_1!")).toBe("hopmi_1");
    expect(normalizeName("a".repeat(40))).toHaveLength(32);
  });

  it("turns a prompt draft into a command; the body is also the description (Q-P)", () => {
    const input = draftToInput(
      { ...EMPTY_DRAFT, name: "hop", body: " Summarise {text} " },
      system,
      undefined,
      "en",
    );
    expect(input).toEqual({
      kind: "prompt",
      name: "hop",
      aliases: [],
      description: { vi: "Summarise {text}", en: "Summarise {text}" },
      enabled: true,
      template: "Summarise {text}",
    });
  });

  it("refuses a prompt with no {text}", () => {
    expect(
      draftToInput({ ...EMPTY_DRAFT, name: "hop", body: "no slot" }, system, undefined, "en"),
    ).toBeNull();
  });

  it("maps a mood body by the localized expression name or the raw key (Q-Q)", () => {
    const vi = { ...EMPTY_DRAFT, kind: "mood" as const, name: "haohung" };
    const key = (body: string, locale: "vi" | "en") =>
      draftToInput({ ...vi, body }, system, undefined, locale);
    // The canvas example: a feeling word, then the expression name.
    expect(key("hào hứng, biểu cảm Vui", "vi")).toMatchObject({ expressionKey: "joy" });
    expect(key("VUI", "vi")).toMatchObject({ expressionKey: "joy" });
    expect(key("Thương", "vi")).toMatchObject({ expressionKey: "love" });
    expect(key("buon ngu", "vi")).toMatchObject({ expressionKey: "sleep" });
    expect(key("Dỗi", "vi")).toMatchObject({ expressionKey: "sulk" });
    expect(key("excited, Joyful expression", "en")).toMatchObject({ expressionKey: "joy" });
    expect(key("sulk", "en")).toMatchObject({ expressionKey: "sulk" });
    expect(key("hào hứng", "vi")).toBeNull();
    expect(key("excited", "en")).toBeNull();
  });

  it("maps a mood body only when it is a known expression key (Q-Q)", () => {
    const draft = { ...EMPTY_DRAFT, kind: "mood" as const, name: "vui" };
    expect(draftToInput({ ...draft, body: "joy" }, system, undefined, "en")).toMatchObject({
      kind: "mood",
      expressionKey: "joy",
    });
    expect(draftToInput({ ...draft, body: "excited" }, system, undefined, "en")).toBeNull();
  });

  it("resolves a shortcut to a system command by name or alias, the rest are arguments", () => {
    const draft = { ...EMPTY_DRAFT, kind: "shortcut" as const, name: "nghitrua" };
    expect(draftToInput({ ...draft, body: "/quiet 13:30" }, system, undefined, "en")).toMatchObject(
      {
        kind: "shortcut",
        targetCommandId: "quiet",
        presetArgs: ["13:30"],
      },
    );
    expect(
      draftToInput({ ...draft, body: "yen_lang 13:30" }, system, undefined, "en"),
    ).toMatchObject({
      targetCommandId: "quiet",
    });
    expect(draftToInput({ ...draft, body: "/nope" }, system, undefined, "en")).toBeNull();
  });

  it("keeps the aliases and the switch of the command being edited", () => {
    const draft = draftFromCustom(prompt, system, "en");
    expect(draft).toEqual({ kind: "prompt", name: "hop", body: "Summarise {text}", orig: "hop" });
    expect(draftToInput(draft, system, prompt, "en")).toMatchObject({
      aliases: ["h"],
      enabled: false,
    });
  });

  it("shows the body of each kind as one line", () => {
    expect(bodyOf(prompt, system, "en")).toBe("Summarise {text}");
    expect(
      bodyOf({ ...prompt, kind: "mood", expressionKey: "joy" } as CustomCommandInput, system, "en"),
    ).toBe("Joyful");
    expect(
      bodyOf({ ...prompt, kind: "mood", expressionKey: "joy" } as CustomCommandInput, system, "vi"),
    ).toBe("Vui");
    expect(
      bodyOf(
        {
          kind: "shortcut",
          name: "nt",
          aliases: [],
          description: prompt.description,
          enabled: true,
          targetCommandId: "quiet",
          presetArgs: ["13:30"],
        },
        system,
        "en",
      ),
    ).toBe("/quiet 13:30");
  });

  it("flags a name used by a system command, its alias or another own command", () => {
    const own = [prompt];
    const draft = { ...EMPTY_DRAFT, name: "today", body: "x" };
    expect(nameTaken(draft, own, system)).toBe(true);
    expect(nameTaken({ ...draft, name: "hom_nay" }, own, system)).toBe(true);
    expect(nameTaken({ ...draft, name: "hop" }, own, system)).toBe(true);
    expect(nameTaken({ ...draft, name: "h" }, own, system)).toBe(true);
    expect(nameTaken({ ...draft, name: "fresh" }, own, system)).toBe(false);
    expect(nameTaken({ ...draft, name: "hop", orig: "hop" }, own, system)).toBe(false);
  });

  it("is ready only with a free name and a body the contract accepts", () => {
    const ok = { ...EMPTY_DRAFT, name: "hop", body: "Do {text}" };
    expect(isReady(ok, [], system, "en")).toBe(true);
    expect(isReady({ ...ok, name: "" }, [], system, "en")).toBe(false);
    expect(isReady({ ...ok, body: "  " }, [], system, "en")).toBe(false);
    expect(isReady({ ...ok, name: "today" }, [], system, "en")).toBe(false);
  });
});

describe("row text", () => {
  const mood = {
    kind: "mood",
    name: "hh",
    aliases: [],
    description: { vi: "Mô tả vui", en: "Happy note" },
    enabled: true,
    expressionKey: "joy",
  } as CustomCommandInput;

  it("shows the description of the locale, for a mood and a prompt", () => {
    expect(rowText(mood, system, "en")).toBe("Happy note");
    expect(rowText(mood, system, "vi")).toBe("Mô tả vui");
    expect(rowText(prompt, system, "vi")).toBe("Tóm tắt {text}");
    expect(rowText(prompt, system, "en")).toBe("Summarise {text}");
  });

  it("falls back to the expression name, never the raw key, for an empty description", () => {
    const empty = { ...mood, description: { vi: " ", en: "" } } as CustomCommandInput;
    expect(rowText(empty, system, "en")).toBe("Joyful");
    expect(rowText(empty, system, "vi")).toBe("Vui");
  });

  it("keeps the stored description when a mood is edited and saved again", () => {
    const draft = draftFromCustom(mood, system, "en");
    expect(draft.body).toBe("Joyful");
    expect(draftToInput(draft, system, mood, "en")?.description).toEqual(mood.description);
    expect(draftToInput({ ...draft, body: "Loving" }, system, mood, "en")).toMatchObject({
      expressionKey: "love",
      description: mood.description,
    });
  });

  it("uses it in the try answer", () => {
    expect(tryCommand("/hh", [mood], system, "en")).toMatchObject({ description: "Happy note" });
  });
});

describe("try a command", () => {
  const own: CustomCommandInput[] = [prompt, { ...prompt, name: "on", aliases: [], enabled: true }];
  const run = (text: string) => tryCommand(text, own, system, "en");

  it("answers each canvas case", () => {
    expect(run("")).toEqual({ kind: "empty" });
    expect(run("hello")).toEqual({ kind: "plain" });
    expect(run("/nope")).toEqual({ kind: "unknown" });
    expect(run("/hop")).toEqual({ kind: "off", name: "/hop" });
    expect(run("/today now")).toEqual({
      kind: "hit",
      name: "/today",
      description: en["commands.desc.today"],
    });
    expect(run("/hom_nay")).toMatchObject({ kind: "hit", name: "/today" });
    expect(run("/on")).toEqual({ kind: "hit", name: "/on", description: "Summarise {text}" });
  });

  it("describes a system command in the chosen locale", () => {
    expect(tryCommand("/today", [], system, "vi")).toMatchObject({
      description: vi["commands.desc.today"],
    });
  });
});

describe("locale files", () => {
  const names = (l: Record<string, string>) =>
    Object.keys(l)
      .filter((k) => k.startsWith("commands."))
      .sort();

  it("has the same commands keys in vi and en", () => {
    expect(names(vi)).toEqual(names(en));
  });

  it("describes every shipped system command in both locales", () => {
    for (const id of [
      "help",
      "model",
      "usage",
      "status",
      "new",
      "stop",
      "lang",
      "strict",
      "quiet",
      "skin",
      "task",
      "spend",
      "remember",
      "forget",
      "summary",
      "today",
      "week",
      "budget",
      "happy",
      "sad",
      "tired",
      "stressed",
      "angry",
      "reason",
    ]) {
      expect((en as Record<string, string>)[`commands.desc.${id}`]).toBeTruthy();
      expect((vi as Record<string, string>)[`commands.desc.${id}`]).toBeTruthy();
    }
  });
});
