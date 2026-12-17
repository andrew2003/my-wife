/** Spec 11, section 1: each user has a private address `u-<token>@in.<domain>`. */
import { randomBytes } from "node:crypto";

export interface ForwardingAddressStore {
  /** The user's token; `candidate` is stored only when they have none yet. Must be atomic. */
  claimToken(userId: string, candidate: string, now: Date): Promise<string>;
  findUserByToken(token: string): Promise<string | null>;
}

export class MemoryForwardingAddressStore implements ForwardingAddressStore {
  private readonly byUser = new Map<string, string>();

  async claimToken(userId: string, candidate: string, _now: Date) {
    const token = this.byUser.get(userId) ?? candidate;
    this.byUser.set(userId, token);
    return token;
  }

  async findUserByToken(token: string) {
    for (const [userId, own] of this.byUser) if (own === token) return userId;
    return null;
  }
}

/** 80 random bits, lower case: mail systems do not keep the case of an address reliably. */
export const newAddressToken = () => randomBytes(10).toString("hex");

export const forwardingAddress = (token: string, mailDomain: string) => `u-${token}@${mailDomain}`;

/** `in.<domain>` from the deployment's public domain; null when it is missing or malformed. */
export function mailDomainOf(domain: string | undefined): string | null {
  const name = (domain ?? "").trim().toLowerCase().replace(/\.$/, "");
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(name) ? `in.${name}` : null;
}
