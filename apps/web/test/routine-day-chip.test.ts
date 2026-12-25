import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { SKINS, contrastRatio, generateTokensCss } from "../lib/theme";

const appDir = new URL("../app/", import.meta.url);
const read = (file: string) => readFileSync(new URL(file, appDir), "utf8");

/** The token a property of the late day chip is painted with. */
function lateChipToken(property: "background" | "color"): string {
  const rule = /\.routine-day\[data-mark="late"\]\s*\{([^}]*)\}/.exec(read("routines.css"))?.[1];
  const token = new RegExp(`(?:^|;)\\s*${property}:\\s*var\\((--[\\w-]+)\\)`).exec(rule ?? "")?.[1];
  if (!token) throw new Error(`the late day chip has no ${property} token`);
  return token;
}

describe("late day chip of the routine card", () => {
  const combos = SKINS.flatMap((skin) =>
    (["light", "dark"] as const).map((mode) => [skin, mode] as const),
  );

  it.each(combos)("is readable in the %s skin, %s mode", (skin, mode) => {
    const css = generateTokensCss();
    const selector = mode === "dark" ? `[data-skin="${skin}"][data-mode="dark"]` : ":root";
    const block = css.slice(css.indexOf(`\n${selector} {`));
    const value = (token: string) => {
      const declared = new RegExp(`${token}:\\s*(#[0-9A-Fa-f]{6});`);
      // A skin block that does not set the token inherits the shared one from `:root`.
      const found = declared.exec(block.slice(0, block.indexOf("\n}")))?.[1];
      return found ?? declared.exec(css)![1]!;
    };
    expect(
      contrastRatio(value(lateChipToken("color")), value(lateChipToken("background"))),
    ).toBeGreaterThanOrEqual(4.5);
  });

  it("uses tokens that no screen stylesheet redefines", () => {
    const tokens = [lateChipToken("color"), lateChipToken("background")];
    const redefined = readdirSync(appDir)
      .filter((file) => file.endsWith(".css") && file !== "tokens.css")
      .flatMap((file) =>
        tokens
          .filter((token) => new RegExp(`${token}\\s*:`).test(read(file)))
          .map((token) => `${file} ${token}`),
      );
    expect(redefined).toEqual([]);
  });
});
