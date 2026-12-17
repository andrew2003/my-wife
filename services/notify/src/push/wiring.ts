/** Builds web push from the environment for a host (main.ts and the dev runner). */
import { createECDH } from "node:crypto";
import { createPushService, type PushService, type PushStore } from "./push-service";
import type { VapidConfig } from "./vapid";

type Env = Record<string, string | undefined>;

/** True when the two base64url values are the halves of one P-256 key pair. */
function isKeyPair(publicKey: string, privateKey: string): boolean {
  try {
    const ecdh = createECDH("prime256v1");
    ecdh.setPrivateKey(Buffer.from(privateKey, "base64url"));
    return (
      Buffer.from(privateKey, "base64url").length === 32 &&
      ecdh.getPublicKey("base64url") === publicKey
    );
  } catch {
    return false;
  }
}

/**
 * The VAPID settings, or undefined when they are absent or unusable. The check also keeps a
 * private key pasted into `VAPID_PUBLIC_KEY` from ever being served. Values are never logged.
 */
function vapidFromEnv(env: Env, log: (line: string) => void): VapidConfig | undefined {
  const publicKey = env.VAPID_PUBLIC_KEY;
  const privateKey = env.VAPID_PRIVATE_KEY;
  if (!publicKey && !privateKey) return undefined;
  const subject = env.VAPID_SUBJECT || (env.ADMIN_EMAIL ? `mailto:${env.ADMIN_EMAIL}` : "");
  if (!publicKey || !privateKey || !isKeyPair(publicKey, privateKey)) {
    log("VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY are not a P-256 key pair; web push is off");
    return undefined;
  }
  if (!subject) {
    log("neither VAPID_SUBJECT nor ADMIN_EMAIL is set; web push is off");
    return undefined;
  }
  return { publicKey, privateKey, subject };
}

export interface PushWiringOptions {
  store: PushStore;
  /** 32-byte key that seals subscriptions (`SECRETS_MASTER_KEY`); push is off without it. */
  secretKey: Buffer | undefined;
  now: () => Date;
  log?: (line: string) => void;
}

export function createPushFromEnv(env: Env, options: PushWiringOptions): PushService | undefined {
  const { secretKey, log = () => {} } = options;
  const vapid = vapidFromEnv(env, log);
  if (!vapid || !secretKey) return undefined;
  return createPushService({ ...options, vapid, secretKey, log });
}
