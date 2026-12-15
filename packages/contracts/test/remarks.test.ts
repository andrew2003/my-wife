import { describe, expect, it } from "vitest";
import { RemarkRequestSchema, RemarkResponseSchema } from "../src";

describe("RemarkRequestSchema", () => {
  const table: [string, unknown, boolean][] = [
    ["screen and facts", { screen: "budget", facts: { left: 5, due: "07:30" } }, true],
    ["with locale", { screen: "budget-sheet", facts: {}, locale: "vi" }, true],
    ["unknown locale", { screen: "budget", facts: {}, locale: "fr" }, false],
    ["missing screen", { facts: {} }, false],
    ["uppercase screen", { screen: "Budget", facts: {} }, false],
    ["screen too long", { screen: `a${"b".repeat(64)}`, facts: {} }, false],
    ["nested fact", { screen: "budget", facts: { a: { b: 1 } } }, false],
    ["array facts", { screen: "budget", facts: [1] }, false],
    ["null facts", { screen: "budget", facts: null }, false],
  ];
  it.each(table)("%s", (_name, value, ok) => {
    expect(RemarkRequestSchema.safeParse(value).success).toBe(ok);
  });
});

describe("RemarkResponseSchema", () => {
  const table: [string, unknown, boolean][] = [
    ["model", { ok: true, data: { text: "Well done.", source: "model" } }, true],
    ["fallback", { ok: true, data: { text: "Keep going.", source: "fallback" } }, true],
    ["empty text", { ok: true, data: { text: "", source: "model" } }, false],
    ["bad source", { ok: true, data: { text: "x", source: "cache" } }, false],
    ["error reply", { ok: false, error: "invalid_request" }, false],
  ];
  it.each(table)("%s", (_name, value, ok) => {
    expect(RemarkResponseSchema.safeParse(value).success).toBe(ok);
  });
});
