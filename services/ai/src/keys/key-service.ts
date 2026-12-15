import { randomUUID } from "node:crypto";
import type { LlmKeyView, ModelRole } from "@my-wife/contracts";
import type { LlmProvider } from "./key-validator";
import { detectProvider, pickDefaultModel, type ModelCatalog } from "./model-catalog";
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

export interface SavedKey {
  key: LlmKeyView;
  /** Model ids the provider lists for this key; empty when the key is invalid. */
  models: string[];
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
}

const view = (k: StoredLlmKey): LlmKeyView => ({
  provider: k.provider,
  model: k.model,
  keyId: k.keyId,
  valid: k.valid,
  role: k.role,
});

/** Stores user keys encrypted. Plaintext leaves only through `resolve`, inside this service. */
export class LlmKeyService {
  constructor(private readonly deps: LlmKeyServiceDeps) {}

  /** The user gives only the key; provider and model list come from the provider itself. */
  async save(userId: string, input: { apiKey: string }): Promise<SavedKey> {
    const ring = this.ring();
    const provider = detectProvider(input.apiKey);
    if (!provider) throw new ProviderUnknownError();
    // A failure may quote the key; the error is dropped and the key counts as invalid.
    const models = await this.deps.catalog
      .listModels(provider, input.apiKey)
      .catch((): string[] => []);
    const model = pickDefaultModel(provider, models);
    const valid = model !== null;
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
    const stored: StoredLlmKey = {
      keyId: `key_${randomUUID()}`,
      userId,
      provider: input.provider,
      model: input.model,
      role: input.role,
      valid: true,
      sealed: encryptSecret(input.apiKey, ring, `${userId}:llm_key:${input.role}`),
    };
    await this.deps.store.put(stored);
    await this.deps.publish({
      name: "llm_key.saved",
      payload: { role: input.role, keyId: stored.keyId },
    });
    return view(stored);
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
    const apiKey = decryptSecret(row.sealed, this.ring(), `${userId}:llm_key:${role}`);
    return { provider: row.provider, model: row.model, apiKey };
  }
}
