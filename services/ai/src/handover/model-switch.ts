import { SETTINGS, type Locale, type ModelRole } from "@my-wife/contracts";
import type { KeyValidator, LlmKeyService, LlmProvider } from "../keys";
import type { LlmProvider as ChatProvider } from "../llm";
import { runHandoverTest, type HandoverFact, type HandoverResult } from "./handover-service";

export interface ModelCandidate {
  provider: LlmProvider;
  model: string;
  role: ModelRole;
  apiKey: string;
}

export type ModelSwitchResult =
  | { kind: "provider_unavailable" }
  | { kind: "not_ready" }
  | { kind: "key_invalid" }
  | { kind: "done"; result: HandoverResult };

export interface ModelSwitcherDeps {
  keys: LlmKeyService;
  validator: KeyValidator;
  readSettings: (userId: string) => Promise<Record<string, unknown>>;
  handoverFacts?: (userId: string) => Promise<HandoverFact[]>;
  providerFor?: (candidate: { provider: string; model: string; apiKey: string }) => ChatProvider;
  locale: Locale;
  publish: (event: {
    name: "ai.handover_passed" | "ai.handover_failed" | "ai.model_changed";
    payload: unknown;
  }) => Promise<void>;
}

/**
 * The one place a model is enabled: the candidate must pass the handover test at the user's
 * `ai.handover_pass_ratio` before its key replaces the active one. A failed test leaves the old
 * model active. Secrets errors from the key service propagate to the caller.
 */
export function createModelSwitcher(deps: ModelSwitcherDeps) {
  return async function switchModel(
    userId: string,
    input: ModelCandidate,
  ): Promise<ModelSwitchResult> {
    // Fail closed: without a real adapter for the candidate there is nothing to test.
    if (!deps.providerFor) return { kind: "provider_unavailable" };
    const facts = (await deps.handoverFacts?.(userId)) ?? [];
    // A run with no questions proves nothing, so it never enables a model.
    if (facts.length === 0) return { kind: "not_ready" };
    let keyOk: boolean;
    try {
      keyOk = await deps.validator.validate(input);
    } catch {
      keyOk = false;
    }
    if (!keyOk) return { kind: "key_invalid" };
    const def = SETTINGS["ai.handover_pass_ratio"];
    const ratio = def.schema.safeParse((await deps.readSettings(userId))["ai.handover_pass_ratio"]);
    const result = await runHandoverTest({
      provider: deps.providerFor(input),
      userId,
      facts,
      locale: deps.locale,
      role: input.role,
      passRatio: ratio.success ? ratio.data : def.default,
    });
    if (result.state === "failed") {
      await deps.publish({
        name: "ai.handover_failed",
        payload: {
          role: input.role,
          passRatio: result.passRatio,
          failedQuestions: result.failedQuestions,
        },
      });
      return { kind: "done", result };
    }
    await deps.keys.saveChosen(userId, input);
    await deps.publish({
      name: "ai.handover_passed",
      payload: { role: input.role, passRatio: result.passRatio },
    });
    await deps.publish({
      name: "ai.model_changed",
      payload: { role: input.role, provider: input.provider, model: input.model },
    });
    return { kind: "done", result };
  };
}
