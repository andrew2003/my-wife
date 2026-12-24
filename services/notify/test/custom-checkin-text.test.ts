/** The reminder and button of a user routine have words in both locales (#1723). */
import { describe, expect, it } from "vitest";
import { optionLabel, renderMessage } from "../src/i18n";

const params = { name: "Stretch", time: "17:00", deadline: "17:15" };

describe.each(["en", "vi"] as const)("the check-in of a user routine in %s", (locale) => {
  it("names the routine, its time and the deadline", () => {
    const text = renderMessage({ key: "routine.checkin.custom", params }, locale);
    for (const value of Object.values(params)) expect(text).toContain(value);
  });

  it("has a message without a check-in", () => {
    const { name, time } = params;
    const text = renderMessage({ key: "routine.reminder.custom", params: { name, time } }, locale);
    expect(text).toContain(name);
    expect(text).toContain(time);
  });

  it("has a button label", () => {
    const labelKey = "routine.done_button";
    expect(optionLabel({ labelKey }, locale)).not.toBe(labelKey);
  });
});
