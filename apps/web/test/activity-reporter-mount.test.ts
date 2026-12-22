import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { AppShell } from "../components/app-shell";
import type { CurrentUser } from "../lib/session";

// The reporter renders nothing and works in an effect, so a marker stands in for it.
vi.mock("../components/activity-reporter", () => ({
  ActivityReporter: () => h("i", { "data-activity-reporter": true }),
}));

const user: CurrentUser = {
  id: "11111111-1111-4111-8111-111111111111",
  email: "an@example.com",
  state: "active",
  role: "user",
  locale: "vi",
  lastSeenAt: null,
};

describe("app shell", () => {
  it("mounts the web activity reporter once", () => {
    const html = renderToStaticMarkup(h(AppShell, { locale: "en", user, children: null }));
    expect(html.match(/data-activity-reporter/g)).toHaveLength(1);
  });
});
