/** `schedule`'s replies on a closed wake challenge are rendered here (#1644). */
import { describe, expect, it } from "vitest";
import { renderMessage } from "../src/i18n";

describe("replies on a closed wake challenge", () => {
  const rows = ["routine.wake_photo_limit", "routine.wake_photo_limit_excused"].flatMap((key) =>
    (["vi", "en"] as const).map((locale) => ({ key, locale })),
  );

  it.each(rows)("$key is text in $locale", ({ key, locale }) => {
    expect(renderMessage({ key, params: {} }, locale)).not.toBe(key);
  });
});
