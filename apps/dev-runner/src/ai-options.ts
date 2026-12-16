import { createDemoRemarkProvider } from "@my-wife/ai";
import type { LlmProvider } from "@my-wife/ai";

/**
 * Options of the ai service in the dev runner. Both are for the demo only (DEMO_LOGIN=1): the
 * canvas sample `/hop`, and a provider that answers companion remarks with the canvas sentences.
 */
export function aiDemoOptions(env: NodeJS.ProcessEnv): {
  seedSampleCommands?: true;
  provider?: LlmProvider;
} {
  return env.DEMO_LOGIN === "1"
    ? { seedSampleCommands: true, provider: createDemoRemarkProvider() }
    : {};
}
