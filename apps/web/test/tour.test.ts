/**
 * The product tour. It was a modal over the signed-in shell (MW-010); it is now step 1 of
 * first-time setup, as on the `Onboarding` artboard (MW-267, lead decision L-5).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi as vitest } from "vitest";
import en from "../locales/en.json";
import vi from "../locales/vi.json";
import { completeStep, TOUR_SCREENS } from "../lib/onboarding";

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("tour of the screens", () => {
  it("shows the seven screens of the artboard with a name and a line in both locales", () => {
    expect(TOUR_SCREENS).toEqual([
      "home",
      "schedule",
      "budget",
      "routines",
      "inbox",
      "todo",
      "settings",
    ]);
    for (const id of TOUR_SCREENS) {
      for (const part of ["name", "text"]) {
        expect(vi).toHaveProperty([`onboarding.tour.${id}.${part}`]);
        expect(en).toHaveProperty([`onboarding.tour.${id}.${part}`]);
      }
    }
  });

  it("is no longer drawn over the signed-in shell", () => {
    const shell = readFileSync(join(import.meta.dirname, "..", "components/app-shell.tsx"), "utf8");
    expect(shell).not.toMatch(/ProductTour|product-tour/);
  });
});

describe("completeStep", () => {
  it.each([true, false])("records the tour with skipped %s", async (skipped) => {
    const f = vitest.fn(async (_u: string, _i: RequestInit) =>
      json(200, { ok: true, data: { step: "tour", skipped } }),
    );
    expect(await completeStep("tour", skipped, f as never)).toBe(true);
    expect(f.mock.calls[0]![0]).toBe("/api/onboarding/steps");
    expect(f.mock.calls[0]![1].method).toBe("POST");
    expect(JSON.parse(String(f.mock.calls[0]![1].body))).toEqual({ step: "tour", skipped });
  });

  it("reports a failure", async () => {
    expect(await completeStep("tour", false, (async () => json(503, {})) as never)).toBe(false);
  });
});
