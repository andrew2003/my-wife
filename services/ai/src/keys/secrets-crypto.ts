import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;

export type Keyring = { currentKeyId: string; keys: Map<string, Buffer> };

/** A sealed secret: which key encrypted it and `base64(nonce | tag | ciphertext)`. */
export type SealedSecret = { keyId: string; payload: string };

function decodeKey(id: string, base64: string): Buffer {
  const key = Buffer.from(base64, "base64");
  if (key.length !== KEY_BYTES) throw new Error(`secrets key ${id} must be ${KEY_BYTES} bytes`);
  return key;
}

/**
 * Builds the keyring from configuration. `previousKeys` is `id:base64,id:base64` and only
 * exists so rows written before a rotation stay readable (each row stores its `key_id`).
 */
export function parseKeyring(input: {
  currentKeyId: string;
  masterKey: string;
  previousKeys?: string;
}): Keyring {
  const keys = new Map<string, Buffer>();
  for (const entry of (input.previousKeys ?? "").split(",").filter(Boolean)) {
    const at = entry.indexOf(":");
    if (at <= 0) throw new Error("secrets previous keys must look like id:base64,id:base64");
    const id = entry.slice(0, at);
    keys.set(id, decodeKey(id, entry.slice(at + 1)));
  }
  keys.set(input.currentKeyId, decodeKey(input.currentKeyId, input.masterKey));
  return { currentKeyId: input.currentKeyId, keys };
}

/** The keyring of the service configuration; null without a master key. */
export function keyringFrom(config: {
  secretsMasterKey?: string;
  secretsKeyId: string;
  secretsPreviousKeys?: string;
}): Keyring | null {
  if (!config.secretsMasterKey) return null;
  return parseKeyring({
    currentKeyId: config.secretsKeyId,
    masterKey: config.secretsMasterKey,
    previousKeys: config.secretsPreviousKeys,
  });
}

function seal(plain: Buffer, ring: Keyring, binding: string): Buffer {
  const key = ring.keys.get(ring.currentKeyId);
  if (!key) throw new Error("current secrets key missing");
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(Buffer.from(binding));
  const body = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([nonce, cipher.getAuthTag(), body]);
}

function open(keyId: string, raw: Buffer, ring: Keyring, binding: string): Buffer {
  const key = ring.keys.get(keyId);
  if (!key) throw new Error(`unknown secrets key ${keyId}`);
  const decipher = createDecipheriv("aes-256-gcm", key, raw.subarray(0, NONCE_BYTES));
  decipher.setAAD(Buffer.from(binding));
  decipher.setAuthTag(raw.subarray(NONCE_BYTES, NONCE_BYTES + TAG_BYTES));
  return Buffer.concat([decipher.update(raw.subarray(NONCE_BYTES + TAG_BYTES)), decipher.final()]);
}

/** `binding` (for example `userId:kind`) is authenticated, so a row cannot be moved to another owner. */
export function encryptSecret(plain: string, ring: Keyring, binding: string): SealedSecret {
  const payload = seal(Buffer.from(plain, "utf8"), ring, binding).toString("base64");
  return { keyId: ring.currentKeyId, payload };
}

export function decryptSecret(sealed: SealedSecret, ring: Keyring, binding: string): string {
  const raw = Buffer.from(sealed.payload, "base64");
  return open(sealed.keyId, raw, ring, binding).toString("utf8");
}

/** A sealed file: like `SealedSecret`, but raw bytes, so a large one is not held as base64. */
export type SealedBytes = { keyId: string; payload: Buffer };

export function encryptBytes(plain: Buffer, ring: Keyring, binding: string): SealedBytes {
  return { keyId: ring.currentKeyId, payload: seal(plain, ring, binding) };
}

export function decryptBytes(sealed: SealedBytes, ring: Keyring, binding: string): Buffer {
  return open(sealed.keyId, sealed.payload, ring, binding);
}
