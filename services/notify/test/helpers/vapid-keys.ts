import { createECDH } from "node:crypto";

/** A fresh throwaway VAPID key pair; nothing secret is committed. */
export function vapidKeys() {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  // getPrivateKey drops leading zero bytes; a VAPID private key is always 32 bytes.
  const scalar = Buffer.concat([Buffer.alloc(32), ecdh.getPrivateKey()]).subarray(-32);
  return {
    publicKey: ecdh.getPublicKey().toString("base64url"),
    privateKey: scalar.toString("base64url"),
  };
}
