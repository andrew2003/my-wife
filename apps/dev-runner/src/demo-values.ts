/**
 * Made-up credentials of the demo (#924). None of them opens anything: they are answered only by
 * the stand-ins of this dev runner, which never call a provider. All are safe to publish.
 */
import { createHash, createPrivateKey, createPublicKey } from "node:crypto";

export const DEMO_LLM_API_KEY = "sk-ant-demo-made-up-key";
/** The key already stored for the main demo user; Settings shows it ending in `4f2a` (B-134). */
export const DEMO_MAIN_LLM_API_KEY = "sk-ant-demo-made-up-key-4f2a";
/** The model names of the Settings artboard, in its order. */
export const DEMO_LLM_MODELS = [
  "claude-fable-5-2",
  "claude-opus-5-5",
  "claude-sonnet-5-5",
  "claude-haiku-5-5",
];

export const DEMO_TELEGRAM_BOT_TOKEN = "1000000001:demo-made-up-bot-token";
export const DEMO_TELEGRAM_BOT_USERNAME = "my_wife_demo_bot";

export const DEMO_DISCORD_BOT_TOKEN = "demo-made-up-discord-token";
export const DEMO_DISCORD_APPLICATION_ID = "900000000000000001";

/** Fixed, so the public key to paste in setup is the same at every start. It protects nothing. */
export const DEMO_DISCORD_PRIVATE_KEY = createPrivateKey({
  key: Buffer.concat([
    // DER prefix of an Ed25519 PKCS#8 key; the 32 byte seed follows.
    Buffer.from("302e020100300506032b657004220420", "hex"),
    createHash("sha256").update("my-wife demo discord bot").digest(),
  ]),
  format: "der",
  type: "pkcs8",
});
export const DEMO_DISCORD_PUBLIC_KEY = createPublicKey(DEMO_DISCORD_PRIVATE_KEY)
  .export({ type: "spki", format: "der" })
  .subarray(-32)
  .toString("hex");
