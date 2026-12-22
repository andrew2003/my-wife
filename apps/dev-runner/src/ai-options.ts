import { createDemoHandoverProvider, createDemoRemarkProvider, ModelListError } from "@my-wife/ai";
import type { createApp, LlmProvider, MemoryStore } from "@my-wife/ai";
import { DEMO_LLM_API_KEY, DEMO_LLM_MODELS, DEMO_MAIN_LLM_API_KEY } from "./demo-values";

type ModelCatalog = NonNullable<NonNullable<Parameters<typeof createApp>[1]>["modelCatalog"]>;

const DEMO_KEYS: readonly string[] = [DEMO_LLM_API_KEY, DEMO_MAIN_LLM_API_KEY];

/**
 * Knows the made-up keys only; every other key is answered as a provider refuses one (401),
 * without being sent anywhere.
 */
const demoModelCatalog: ModelCatalog = {
  async listModels(provider, apiKey) {
    if (provider !== "anthropic" || !DEMO_KEYS.includes(apiKey)) throw new ModelListError(401);
    return [...DEMO_LLM_MODELS];
  },
};

/**
 * Options of the ai service in the dev runner. All are for the demo only (DEMO_LOGIN=1): the
 * canvas sample `/hop`, a provider that answers companion remarks with the canvas sentences, a
 * model list for the made-up API keys, and a candidate model that passes the handover test.
 */
export function aiDemoOptions(
  env: NodeJS.ProcessEnv,
  memoryStore?: MemoryStore,
): {
  seedSampleCommands?: true;
  provider?: LlmProvider;
  modelCatalog?: ModelCatalog;
  providerFor?: () => LlmProvider;
  memoryStore?: MemoryStore;
} {
  return env.DEMO_LOGIN === "1"
    ? {
        seedSampleCommands: true,
        provider: createDemoRemarkProvider(),
        modelCatalog: demoModelCatalog,
        providerFor: createDemoHandoverProvider,
        ...(memoryStore ? { memoryStore } : {}),
      }
    : {};
}
