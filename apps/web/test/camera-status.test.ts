import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { MonitorStatus } from "../components/camera-monitor";

const render = (delegate: "CPU" | null, unavailable: boolean) =>
  renderToStaticMarkup(
    createElement(MonitorStatus, { locale: "en", delegate, unavailable, presence: "present" }),
  );

describe("camera panel status", () => {
  it("says nothing about presence while the model loads", () => {
    expect(render(null, false)).not.toContain("presence-status");
  });
  it("says nothing about presence when the model cannot load", () => {
    expect(render(null, true)).not.toContain("presence-status");
    expect(render("CPU", true)).not.toContain("presence-status");
  });
  it("shows presence once the model is attached", () => {
    expect(render("CPU", false)).toContain("You are in view");
  });
});
