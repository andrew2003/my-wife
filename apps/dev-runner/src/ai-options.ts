import { createDemoRemarkProvider } from "@my-wife/ai";
import type { createApp, LlmProvider, MemoryStore } from "@my-wife/ai";
import { DEMO_LLM_API_KEY, DEMO_LLM_MODELS } from "./demo-values";

type ModelCatalog = NonNullable<NonNullable<Parameters<typeof createApp>[1]>["modelCatalog"]>;

/** Knows the made-up key only; every other key is refused without being sent anywhere. */
const demoModelCatalog: ModelCatalog = {
  async listModels(provider, apiKey) {
    if (provider !== "anthropic" || apiKey !== DEMO_LLM_API_KEY) throw new Error("demo_key_only");
    return [...DEMO_LLM_MODELS];
  },
};

/**
 * Options of the ai service in the dev runner. All are for the demo only (DEMO_LOGIN=1): the
 * canvas sample `/hop`, a provider that answers companion remarks with the canvas sentences, and
 * a model list for the made-up API key.
 */
export function aiDemoOptions(
  env: NodeJS.ProcessEnv,
  memoryStore?: MemoryStore,
): {
  seedSampleCommands?: true;
  provider?: LlmProvider;
  modelCatalog?: ModelCatalog;
  memoryStore?: MemoryStore;
} {
  return env.DEMO_LOGIN === "1"
    ? {
        seedSampleCommands: true,
        provider: createDemoRemarkProvider(),
        modelCatalog: demoModelCatalog,
        ...(memoryStore ? { memoryStore } : {}),
      }
    : {};
}
