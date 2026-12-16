import { describe, expect, it } from "vitest";
import {
  CompleteOnboardingStepResponseSchema,
  SetupAnswersRequestSchema,
  SetupAnswersResponseSchema,
  SetupProgressResponseSchema,
  UpdateLocaleRequestSchema,
  UpdateLocaleResponseSchema,
} from "../src";

const ok = (data: unknown) => ({ ok: true, data });

describe("profile language schemas", () => {
  it.each([
    ["vi", true],
    ["en", true],
    ["fr", false],
    [undefined, false],
  ])("locale %s is valid: %s", (locale, valid) => {
    expect(UpdateLocaleRequestSchema.safeParse({ locale }).success).toBe(valid);
    expect(UpdateLocaleResponseSchema.safeParse(ok({ locale })).success).toBe(valid);
  });
});

describe("setup answers schemas", () => {
  it.each([
    ["registry keys", { answers: { "routine.wake.time": "06:00", "budget.cycle_weeks": 4 } }, true],
    ["no answers", { answers: {} }, false],
    ["an unknown key", { answers: { "no.such.key": 1 } }, false],
    ["a list", { answers: [] }, false],
    ["no answers field", {}, false],
  ])("request with %s is valid: %s", (_name, body, valid) => {
    expect(SetupAnswersRequestSchema.safeParse(body).success).toBe(valid);
  });

  it("reads the changed keys back", () => {
    const parse = (data: unknown) => SetupAnswersResponseSchema.safeParse(ok(data)).success;
    expect(parse({ changedKeys: [] })).toBe(true);
    expect(parse({ changedKeys: ["routine.wake.time"] })).toBe(true);
    expect(parse({})).toBe(false);
  });
});

describe("setup step and progress schemas", () => {
  const item = { step: "llm_key", status: "pending", checked: false, required: true };
  const progress = {
    state: "onboarding",
    items: [item],
    resumeStep: "llm_key",
    missing: ["llm_key"],
  };
  const parse = (data: unknown) => SetupProgressResponseSchema.safeParse(ok(data)).success;

  it("accepts a pending setup and a finished one", () => {
    expect(parse(progress)).toBe(true);
    expect(parse({ ...progress, state: "active", resumeStep: null, missing: [] })).toBe(true);
  });

  it.each([
    ["an unknown status", { ...progress, items: [{ ...item, status: "failed" }] }],
    ["an item without the required mark", { ...progress, items: [{ ...item, required: undefined }] }],
    ["an unknown step", { ...progress, resumeStep: "nope" }],
    ["no resume step field", { ...progress, resumeStep: undefined }],
  ])("rejects %s", (_name, data) => {
    expect(parse(data)).toBe(false);
  });

  it("echoes the recorded step", () => {
    const parseStep = (data: unknown) =>
      CompleteOnboardingStepResponseSchema.safeParse(ok(data)).success;
    expect(parseStep({ step: "tour", skipped: true })).toBe(true);
    expect(parseStep({ step: "tour" })).toBe(false);
  });
});
