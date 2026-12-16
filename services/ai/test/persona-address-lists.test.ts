import { describe, expect, it } from "vitest";
import { buildSystemPrompt } from "../src/chat/persona";

const terms = (user: string[], self: string[], disabled: string[] = []) => ({
  "persona.address_user": {
    vi: [],
    en: [...user, ...disabled].map((text) => ({ text, enabled: !disabled.includes(text) })),
  },
  "persona.self_reference": { vi: [], en: self.map((text) => ({ text, enabled: true })) },
});

describe("persona address lists from settings", () => {
  it("mixes the enabled terms of the user's locale", () => {
    const prompt = buildSystemPrompt("en", [], [], 3, terms(["sweetie", "dear"], ["me"], ["boss"]));
    expect(prompt).toContain("sweetie");
    expect(prompt).toContain("dear");
    expect(prompt).not.toContain("boss");
    expect(prompt).not.toContain("honey");
  });

  it("ignores the other locale's list", () => {
    const values = {
      "persona.address_user": { vi: [{ text: "cưng", enabled: true }], en: [] },
    };
    const prompt = buildSystemPrompt("en", [], [], 3, values);
    expect(prompt).not.toContain("cưng");
    expect(prompt).toContain("honey");
  });

  it.each([
    ["en", "honey", "darling"],
    ["vi", "anh yêu", "em"],
  ] as const)("uses the defaults for empty lists (%s)", (locale, user, self) => {
    for (const values of [
      {},
      { "persona.address_user": { vi: [], en: [] } },
      terms([], [], ["x"]),
      { "persona.address_user": "garbage" },
    ]) {
      const prompt = buildSystemPrompt(locale, [], [], 3, values);
      expect(prompt).toContain(user);
      expect(prompt).toContain(self === "darling" ? "darling" : self);
    }
  });
});
