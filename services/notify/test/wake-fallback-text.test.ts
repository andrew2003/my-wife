/** Wake texts of the button fallback (spec 22 section 4; #1471). */
import { describe, expect, it } from "vitest";
import { renderMessage } from "../src/i18n";

const render = (key: string, locale: "vi" | "en") => renderMessage({ key, params: {} }, locale);

describe.each(["vi", "en"] as const)("wake fallback texts in %s", (locale) => {
  const button = `"${render("routine.wake_button", locale)}"`;

  it("tells the user at the photo limit to tap the I-am-up button", () => {
    expect(render("routine.wake_photo_limit", locale)).toContain(button);
  });

  it("asks for no tap once the morning is excused", () => {
    expect(render("routine.wake_photo_limit_excused", locale)).not.toContain(button);
  });

  it("has a quick question that points at the button", () => {
    const text = render("routine.wake_quick_question", locale);
    expect(text).not.toBe("routine.wake_quick_question");
    expect(text).toContain(button);
  });
});
