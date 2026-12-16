import { describe, expect, it } from "vitest";
import { aiDemoOptions } from "../src/ai-options";

describe("aiDemoOptions", () => {
  it("seeds the sample own commands only when DEMO_LOGIN=1", () => {
    expect(aiDemoOptions({ DEMO_LOGIN: "1" })).toEqual({ seedSampleCommands: true });
    expect(aiDemoOptions({ DEMO_LOGIN: "0" })).toEqual({});
    expect(aiDemoOptions({})).toEqual({});
  });
});
