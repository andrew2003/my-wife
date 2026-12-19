import { describe, expect, it } from "vitest";
import type { Question } from "@my-wife/contracts";
import { answeredFacts } from "../src/questions/answered";

const question: Question = {
  id: "22222222-2222-4222-8222-222222222222",
  sourceService: "budget",
  kind: "budget_category",
  options: [{ value: "food", labelKey: "Food", label: "Eating" }],
  expiresAt: "2026-12-02T00:00:00.000Z",
  state: "answered",
};

describe("answeredFacts", () => {
  it("uses the option label and the topic of the source service", () => {
    expect(answeredFacts(question, "food", "en")).toEqual({ label: "Eating", topic: "money" });
  });

  it("falls back to the value when the option is not found", () => {
    expect(answeredFacts(question, "gone", "en")).toEqual({ label: "gone", topic: "money" });
  });

  it("falls back to the value and topic other when the question is missing", () => {
    expect(answeredFacts(undefined, "food", "en")).toEqual({ label: "food", topic: "other" });
  });
});
