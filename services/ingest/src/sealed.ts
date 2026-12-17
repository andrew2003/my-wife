/** AES-256-GCM for mail text at rest, with the deployment's `SECRETS_MASTER_KEY`. */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;

export type Keyring = { currentKeyId: string; keys: Map<string, Buffer> };

/** `payload` is `base64(nonce | tag | ciphertext)`; `keyId` names the key, for rotation. */
export type Sealed = { keyId: string; payload: string };

function decodeKey(id: string, base64: string): Buffer {
  const key = Buffer.from(base64, "base64");
  if (key.length !== KEY_BYTES) throw new Error(`secrets key ${id} must be ${KEY_BYTES} bytes`);
  return key;
}

/** `previousKeys` is `id:base64,id:base64`, so rows sealed before a rotation stay readable. */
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

/** `binding` is authenticated, so a row cannot be moved to another owner or receipt. */
export function seal(plain: string, ring: Keyring, binding: string): Sealed {
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv("aes-256-gcm", ring.keys.get(ring.currentKeyId)!, nonce);
  cipher.setAAD(Buffer.from(binding));
  const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const payload = Buffer.concat([nonce, cipher.getAuthTag(), body]).toString("base64");
  return { keyId: ring.currentKeyId, payload };
}

export function open(sealed: Sealed, ring: Keyring, binding: string): string {
  const key = ring.keys.get(sealed.keyId);
  if (!key) throw new Error(`unknown secrets key ${sealed.keyId}`);
  const raw = Buffer.from(sealed.payload, "base64");
  const decipher = createDecipheriv("aes-256-gcm", key, raw.subarray(0, NONCE_BYTES), {
    authTagLength: TAG_BYTES,
  });
  decipher.setAAD(Buffer.from(binding));
  decipher.setAuthTag(raw.subarray(NONCE_BYTES, NONCE_BYTES + TAG_BYTES));
  return Buffer.concat([
    decipher.update(raw.subarray(NONCE_BYTES + TAG_BYTES)),
    decipher.final(),
  ]).toString("utf8");
}
