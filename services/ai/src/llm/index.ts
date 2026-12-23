import { FakeLlmProvider } from "./fake-provider";
import type { LlmProvider } from "./provider";

/** Until M4 (MW-125) only the fake provider exists; no key storage is implemented. */
export function createProvider(id: string = "fake"): LlmProvider {
  if (id !== "fake") throw new Error(`provider not available before M4: ${id}`);
  return new FakeLlmProvider();
}
export { FakeLlmProvider } from "./fake-provider";
export { createDemoRemarkProvider } from "./demo-remark-provider";
export { createHttpProvider } from "./http-provider";
export { createKeyedProvider } from "./keyed-provider";

/**
 * Demo only: answers a handover question by repeating what it was given, so a made-up key can
 * pass the check without any call to a real provider. Never wired outside the demo.
 */
export function createDemoHandoverProvider(): LlmProvider {
  return new FakeLlmProvider({ reply: (request) => ({ text: request.system, toolCalls: [] }) });
}
export type { LlmProvider, LlmRequest, LlmResponse, LlmTool, LlmTurn } from "./provider";
