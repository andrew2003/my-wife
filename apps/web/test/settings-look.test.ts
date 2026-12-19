import { DEFAULT_EXPRESSION_MAP } from "@my-wife/contracts";
import { describe, expect, it } from "vitest";
import {
  LOOK_CARDS,
  LOOK_KEYS,
  LOOK_STRICTNESS_NAMES,
  PERSONA_TERM_MAX_LENGTH,
  PERSONA_TERMS_MAX,
  applyChange,
  cardOf,
  commitTerm,
  markSaved,
  parseLookValues,
  parseSection,
  persistChange,
  restore,
  SETTINGS_SECTIONS,
  withTerms,
  type LookModel,
} from "../lib/settings-look";
import en from "../locales/en.json";
import vi from "../locales/vi.json";

const ok = (data: unknown) =>
  Promise.resolve(new Response(JSON.stringify({ ok: true, data }), { status: 200 }));

describe("settings sections", () => {
  it("lists the nine sections in order", () => {
    expect(SETTINGS_SECTIONS).toEqual([
      "look",
      "expr",
      "cmd",
      "time",
      "contract",
      "model",
      "memory",
      "channels",
      "privacy",
    ]);
  });
  it("parses the section from the URL and falls back to look", () => {
    expect(parseSection("expr")).toBe("expr");
    expect(parseSection("privacy")).toBe("privacy");
    expect(parseSection("nope")).toBe("look");
    expect(parseSection(undefined)).toBe("look");
  });
});

describe("parseLookValues", () => {
  it("uses the registry defaults and the locale terms when nothing is stored", () => {
    const look = parseLookValues({});
    expect(look.skin).toBe("navy");
    expect(look.strictness).toBe(3);
    expect(look.expressionSet).toBe("chibi");
    expect(look.expressionMap).toEqual(DEFAULT_EXPRESSION_MAP);
    expect(look.persona.address_user.en.map((t) => [t.text, t.enabled])).toEqual([
      ["honey", true],
      ["darling", true],
      ["my love", true],
      ["hubby", false],
      ["sweetheart", false],
    ]);
    expect(look.persona.self_reference.en.map((t) => [t.text, t.enabled])).toEqual([
      ["I", true],
      ["wife", false],
    ]);
    expect(look.persona.wife_label.en.map((t) => [t.text, t.enabled])).toEqual([
      ["my wife", true],
      ["wifey", false],
      ["dear", false],
      ["missus", false],
    ]);
    expect(look.persona.address_user.vi[0]).toEqual({ text: "anh yêu", enabled: true });
  });
  it("keeps stored lists and parses each value with its registry schema", () => {
    const stored = { vi: [{ text: "anh", enabled: true }], en: [{ text: "boss", enabled: false }] };
    const look = parseLookValues({
      "appearance.skin": "hanfu",
      "persona.address_user": stored,
      "ai.persona_strictness": 5,
      "appearance.expression_set": "silver_face",
      "appearance.expression_map": { ...DEFAULT_EXPRESSION_MAP, bedtime: "joy" },
    });
    expect(look.skin).toBe("hanfu");
    expect(look.persona.address_user).toEqual(stored);
    expect(look.strictness).toBe(5);
    expect(look.expressionSet).toBe("silver_face");
    expect(look.expressionMap.bedtime).toBe("joy");
  });
  it("falls back to the default of a value that does not parse", () => {
    const look = parseLookValues({
      "appearance.skin": "pink",
      "ai.persona_strictness": 9,
      "appearance.expression_set": 3,
      "appearance.expression_map": { greeting: "nope" },
    });
    expect(look.skin).toBe("navy");
    expect(look.strictness).toBe(3);
    expect(look.expressionSet).toBe("chibi");
    expect(look.expressionMap).toEqual(DEFAULT_EXPRESSION_MAP);
  });
  it("reads only the keys of this screen", () => {
    expect(LOOK_KEYS).toEqual([
      "appearance.skin",
      "persona.address_user",
      "persona.self_reference",
      "persona.wife_label",
      "ai.persona_strictness",
      "appearance.expression_set",
      "appearance.expression_map",
    ]);
  });
});

describe("forms of address", () => {
  const list = [
    { text: "honey", enabled: true },
    { text: "darling", enabled: false },
  ];
  it("trims and adds a new term switched on", () => {
    expect(commitTerm(list, -1, "  baby ")).toEqual([...list, { text: "baby", enabled: true }]);
  });
  it("edits a term and keeps its on or off state", () => {
    expect(commitTerm(list, 1, " dear ")).toEqual([
      { text: "honey", enabled: true },
      { text: "dear", enabled: false },
    ]);
  });
  it("refuses empty, too long and too many terms", () => {
    expect(commitTerm(list, -1, "   ")).toBeNull();
    expect(commitTerm(list, -1, "x".repeat(PERSONA_TERM_MAX_LENGTH + 1))).toBeNull();
    expect(commitTerm(list, -1, "x".repeat(PERSONA_TERM_MAX_LENGTH))).not.toBeNull();
    const full = Array.from({ length: PERSONA_TERMS_MAX }, (_, i) => ({
      text: `t${i}`,
      enabled: true,
    }));
    expect(commitTerm(full, -1, "one more")).toBeNull();
    expect(commitTerm(full, 0, "renamed")).not.toBeNull();
  });
  it("writes both locale arrays and changes only the current one", () => {
    const base = parseLookValues({});
    const next = withTerms(base.persona.address_user, "en", list);
    expect(next.en).toEqual(list);
    expect(next.vi).toEqual(base.persona.address_user.vi);
  });
});

describe("strictness names", () => {
  it("names the five levels in both languages", () => {
    expect(LOOK_STRICTNESS_NAMES).toHaveLength(5);
    for (const [i, name] of LOOK_STRICTNESS_NAMES.entries()) {
      expect(en[name as keyof typeof en], name).toBeTruthy();
      expect(vi[name as keyof typeof vi], name).toBeTruthy();
      expect(i).toBeGreaterThanOrEqual(0);
    }
    expect(en["settings.strict.name.3"]).toBe("Balanced");
    expect(vi["settings.strict.name.3"]).toBe("Vừa phải");
  });
});

describe("instant save", () => {
  const model = (): LookModel => {
    const current = parseLookValues({});
    return { current, saved: current };
  };

  it("maps every key to one card", () => {
    expect(LOOK_CARDS).toEqual(["skin", "persona", "strictness", "expressions"]);
    expect(cardOf("appearance.skin")).toBe("skin");
    expect(cardOf("persona.wife_label")).toBe("persona");
    expect(cardOf("ai.persona_strictness")).toBe("strictness");
    expect(cardOf("appearance.expression_map")).toBe("expressions");
    expect(cardOf("appearance.expression_set")).toBe("expressions");
  });

  it("applies a change at once and marks it saved only after the write", () => {
    const change = { key: "appearance.skin", value: "street" } as const;
    const shown = applyChange(model(), change);
    expect(shown.current.skin).toBe("street");
    expect(shown.saved.skin).toBe("navy");
    expect(markSaved(shown, change).saved.skin).toBe("street");
  });

  it("restores the saved value of that key when the write fails", () => {
    const change = { key: "ai.persona_strictness", value: 5 } as const;
    const shown = applyChange(model(), change);
    const other = applyChange(shown, { key: "appearance.skin", value: "silver" });
    const back = restore(other, change.key);
    expect(back.current.strictness).toBe(3);
    expect(back.current.skin).toBe("silver");
  });

  it("puts one PUT /api/settings with the key and value and reads the contract answer", async () => {
    let seen: { url: string; method?: string; body: unknown } | null = null;
    const done = await persistChange({ key: "appearance.skin", value: "hanfu" }, (url, init) => {
      seen = { url, method: init?.method, body: JSON.parse(String(init?.body)) };
      return ok({
        key: "appearance.skin",
        direction: "tightening",
        effectiveFrom: "2026-12-16T00:00:00.000Z",
      });
    });
    expect(done).toBe(true);
    expect(seen).toEqual({
      url: "/api/settings",
      method: "PUT",
      body: { key: "appearance.skin", value: "hanfu" },
    });
  });

  it("reports failure on a bad status, an error body, a bad shape and a network error", async () => {
    const change = { key: "appearance.skin", value: "hanfu" } as const;
    expect(
      await persistChange(change, () => Promise.resolve(new Response("{}", { status: 500 }))),
    ).toBe(false);
    expect(
      await persistChange(change, () =>
        Promise.resolve(
          new Response(JSON.stringify({ ok: false, error: { code: "x", message: "m" } }), {
            status: 200,
          }),
        ),
      ),
    ).toBe(false);
    expect(await persistChange(change, () => ok({ nothing: true }))).toBe(false);
    expect(await persistChange(change, () => Promise.reject(new Error("offline")))).toBe(false);
  });
});
