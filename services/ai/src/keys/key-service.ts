import { randomUUID } from "node:crypto";
import type { LlmKeyTest, LlmKeyTestResult, LlmKeyView, ModelRole } from "@my-wife/contracts";
import type { LlmProvider } from "./key-validator";
import { detectProvider, isKeyRefusal, pickDefaultModel, type ModelCatalog } from "./model-catalog";
import type { LlmKeyStore, StoredLlmKey } from "./key-store";
import { decryptSecret, encryptSecret, type Keyring } from "./secrets-crypto";

export class SecretsUnavailableError extends Error {
  constructor() {
    super("secrets_unavailable");
    this.name = "SecretsUnavailableError";
  }
}

export class ProviderUnknownError extends Error {
  constructor() {
    super("provider_unknown");
    this.name = "ProviderUnknownError";
  }
}

/** Stored when a key fails: the view needs a model id but none is known. */
export const UNKNOWN_MODEL = "unknown";

/** A shorter key gets no hint: four characters would be more than a quarter of it. */
const MIN_HINTED_KEY_LENGTH = 16;

export function keyLastFour(apiKey: string): string | null {
  const key = apiKey.trim();
  return key.length < MIN_HINTED_KEY_LENGTH ? null : key.slice(-4);
}

export interface SavedKey {
  key: LlmKeyView;
  /** Model ids the provider lists for this key; empty when the key is invalid. */
  models: string[];
}

/** The stored list of a key, when it was fetched, and the last test. */
export interface KeyModels {
  models: string[];
  fetchedAt: string | null;
  lastTest: LlmKeyTest | null;
}

export interface ResolvedKey {
  provider: LlmProvider;
  model: string;
  apiKey: string;
}

export interface LlmKeyServiceDeps {
  store: LlmKeyStore;
  catalog: ModelCatalog;
  /** Absent when `SECRETS_MASTER_KEY` is not configured; saving and resolving then fail. */
  ring: Keyring | null;
  publish: (event: {
    name: "llm_key.saved" | "llm_key.invalid";
    payload: { role: ModelRole; keyId: string };
  }) => Promise<void>;
  now?: () => Date;
}

const view = (k: StoredLlmKey): LlmKeyView => ({
  provider: k.provider,
  model: k.model,
  keyId: k.keyId,
  valid: k.valid,
  role: k.role,
  lastFour: k.lastFour ?? null,
  lastTest: k.lastTest ? { at: k.lastTest.at.toISOString(), result: k.lastTest.result } : null,
});

const modelsOf = (k: StoredLlmKey | null): KeyModels => ({
  models: k?.models ?? [],
  fetchedAt: k?.modelsFetchedAt?.toISOString() ?? null,
  lastTest: k ? (view(k).lastTest ?? null) : null,
});

/** Stores user keys encrypted. Plaintext leaves only through `resolve`, inside this service. */
export class LlmKeyService {
  constructor(private readonly deps: LlmKeyServiceDeps) {}

  /** The user gives only the key; provider and model list come from the provider itself. */
  async save(userId: string, input: { apiKey: string }): Promise<SavedKey> {
    const ring = this.ring();
    const provider = detectProvider(input.apiKey);
    if (!provider) throw new ProviderUnknownError();
    const { models, result } = await this.callProvider(provider, input.apiKey);
    const model = pickDefaultModel(provider, models);
    const valid = model !== null;
    const at = this.now();
    const role: ModelRole = "primary";
    const keyId = `key_${randomUUID()}`;
    const stored: StoredLlmKey = {
      keyId,
      userId,
      provider,
      model: model ?? UNKNOWN_MODEL,
      role,
      valid,
      sealed: encryptSecret(input.apiKey, ring, `${userId}:llm_key:${role}`),
      lastFour: keyLastFour(input.apiKey),
      lastTest: { at, result },
      models,
      modelsFetchedAt: result === "ok" ? at : null,
    };
    // An invalid key never displaces a working one of the same role.
    const current = valid ? null : await this.deps.store.getByRole(userId, role);
    if (!current?.valid) await this.deps.store.put(stored);
    await this.deps.publish({
      name: valid ? "llm_key.saved" : "llm_key.invalid",
      payload: { role, keyId },
    });
    return { key: view(stored), models };
  }

  /**
   * Stores a key whose provider and model the caller already chose (the model switch, after the
   * handover test passed).
   */
  async saveChosen(
    userId: string,
    input: { provider: LlmProvider; model: string; role: ModelRole; apiKey: string },
  ): Promise<LlmKeyView> {
    const ring = this.ring();
    const previous = await this.deps.store.getByRole(userId, input.role);
    // The same key with another model keeps what is known about it.
    const same =
      previous?.provider === input.provider && this.open(previous, ring) === input.apiKey;
    const stored: StoredLlmKey = {
      ...(same
        ? {
            lastTest: previous.lastTest,
            models: previous.models,
            modelsFetchedAt: previous.modelsFetchedAt,
          }
        : {}),
      keyId: `key_${randomUUID()}`,
      userId,
      provider: input.provider,
      model: input.model,
      role: input.role,
      valid: true,
      sealed: encryptSecret(input.apiKey, ring, `${userId}:llm_key:${input.role}`),
      lastFour: keyLastFour(input.apiKey),
    };
    await this.deps.store.put(stored);
    await this.deps.publish({
      name: "llm_key.saved",
      payload: { role: input.role, keyId: stored.keyId },
    });
    return view(stored);
  }

  /** Tests the stored primary key and refreshes its list; null when the user has no key. */
  async test(userId: string): Promise<({ key: LlmKeyView } & KeyModels) | null> {
    const ring = this.ring();
    const role: ModelRole = "primary";
    const row = await this.deps.store.getByRole(userId, role);
    if (!row) return null;
    const { models, result } = await this.callProvider(row.provider, this.open(row, ring));
    const at = this.now();
    // Only an answer of the provider changes what is known about the key.
    const patch = {
      lastTest: { at, result },
      ...(result === "refused" ? { valid: false } : {}),
      ...(result === "ok"
        ? {
            valid: true,
            models,
            modelsFetchedAt: at,
            ...(row.model === UNKNOWN_MODEL
              ? { model: pickDefaultModel(row.provider, models)! }
              : {}),
          }
        : {}),
    };
    await this.deps.store.recordTest(userId, row.keyId, patch);
    const next: StoredLlmKey = { ...row, ...patch };
    if (next.valid !== row.valid)
      await this.deps.publish({
        name: next.valid ? "llm_key.saved" : "llm_key.invalid",
        payload: { role, keyId: row.keyId },
      });
    return { key: view(next), ...modelsOf(next) };
  }

  /** What is stored about the primary key; no provider is called. */
  async models(userId: string): Promise<KeyModels> {
    return modelsOf(await this.deps.store.getByRole(userId, "primary"));
  }

  /** A failure may quote the key, so the error is only classified and then dropped. */
  private async callProvider(
    provider: LlmProvider,
    apiKey: string,
  ): Promise<{ models: string[]; result: LlmKeyTestResult }> {
    try {
      const models = await this.deps.catalog.listModels(provider, apiKey);
      // An answer without a single model proves nothing about the key.
      return { models, result: models.length > 0 ? "ok" : "unreachable" };
    } catch (error) {
      return { models: [], result: isKeyRefusal(error) ? "refused" : "unreachable" };
    }
  }

  private open(row: StoredLlmKey, ring: Keyring): string {
    return decryptSecret(row.sealed, ring, `${row.userId}:llm_key:${row.role}`);
  }

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  private ring(): Keyring {
    if (!this.deps.ring) throw new SecretsUnavailableError();
    return this.deps.ring;
  }

  async list(userId: string): Promise<LlmKeyView[]> {
    return (await this.deps.store.list(userId)).map(view);
  }

  async listPage(
    userId: string,
    limit: number,
    after: string | null,
  ): Promise<{ keys: LlmKeyView[]; next: string | null }> {
    const page = await this.deps.store.listPage(userId, limit, after);
    return { keys: page.items.map(view), next: page.next };
  }

  remove(userId: string, keyId: string): Promise<boolean> {
    return this.deps.store.delete(userId, keyId);
  }

  /** Internal only: the decrypted key for a model call. Never route this to a response or a log. */
  async resolve(userId: string, role: ModelRole): Promise<ResolvedKey | null> {
    const row = await this.deps.store.getByRole(userId, role);
    if (!row || !row.valid) return null;
    const apiKey = this.open(row, this.ring());
    return { provider: row.provider, model: row.model, apiKey };
  }
}
