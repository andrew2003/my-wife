/**
 * The stand-ins the manual demo needs to finish setup step 3 offline (#924). This app is never
 * deployed; on top of that everything here needs DEMO_LOGIN=1 and refuses production.
 */
import { createECDH, randomBytes } from "node:crypto";
import { createPushService, InMemoryPushStore, type PushService } from "@my-wife/notify";
import type { DemoTransfer } from "./demo-bank-mail";
import { startDemoBots } from "./demo-bots";

export const DEMO_BOTS_PORT = 4101;

type Env = Record<string, string | undefined>;

export type DemoFakes = {
  /** Base URL of the stand-in bots and their two demo actions. */
  url: string;
  /** Options of the notify service in the runner. */
  notify: { telegramBaseUrl: string; discordBaseUrl: string; push: PushService };
  /** Forgets the Telegram bot the stand-in holds, after the seed has used it. */
  resetTelegram(): void;
  stop(): Promise<void>;
};

/**
 * Configuration the demo adds: a random key that seals the made-up secrets, all of which live in
 * memory. Empty outside the demo, and when a key is already configured.
 */
export function demoConfigEnv(env: Env): { SECRETS_MASTER_KEY?: string } {
  if (env.DEMO_LOGIN !== "1" || env.NODE_ENV === "production" || env.SECRETS_MASTER_KEY) return {};
  return { SECRETS_MASTER_KEY: randomBytes(32).toString("base64") };
}

/** Saves subscriptions like the real service, with its own key pair, and never sends one out. */
function demoPush(now: () => Date): PushService {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  return createPushService({
    store: new InMemoryPushStore(),
    vapid: {
      publicKey: ecdh.getPublicKey("base64url"),
      privateKey: ecdh.getPrivateKey("base64url"),
      subject: "mailto:demo@example.test",
    },
    secretKey: randomBytes(32),
    now,
    fetch: async () => new Response(null, { status: 201 }),
  });
}

export async function startDemoFakes(opts: {
  env: Env;
  notifyUrl: () => string;
  /** Listen port of the stand-in bots; 0 lets the OS pick (tests). */
  port?: number;
  /** The same clock as notify's, simulated when DEMO_NOW is set. */
  now: () => Date;
  deliverTestReceipt?: (email?: string) => Promise<number>;
  deliverTransfer?: (email: string, transfer: DemoTransfer) => Promise<boolean>;
}): Promise<DemoFakes | undefined> {
  if (opts.env.DEMO_LOGIN !== "1") return undefined;
  if (opts.env.NODE_ENV === "production") {
    throw new Error("DEMO_LOGIN must not be set when NODE_ENV is production");
  }
  const bots = await startDemoBots({
    notifyUrl: opts.notifyUrl,
    port: opts.port ?? DEMO_BOTS_PORT,
    now: opts.now,
    deliverTestReceipt: opts.deliverTestReceipt,
    deliverTransfer: opts.deliverTransfer,
  });
  return {
    url: bots.url,
    notify: {
      telegramBaseUrl: bots.url,
      discordBaseUrl: bots.url,
      push: demoPush(opts.now),
    },
    resetTelegram: bots.resetTelegram,
    stop: bots.stop,
  };
}
