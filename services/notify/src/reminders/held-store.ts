import type { OutboundMessage } from "@my-wife/contracts";

/** A message held by quiet hours that still has to reach the chat in a digest. */
export interface HeldMessage {
  message: OutboundMessage;
  /** Only a digest time after this takes the message: when it was held, or last given up. */
  since: string;
}

export interface HeldStore {
  /** Keeps the first record of a message id. */
  add(userId: string, held: HeldMessage): Promise<void>;
  list(userId: string): Promise<HeldMessage[]>;
  /** Users with held messages. */
  userIds(): Promise<string[]>;
  defer(userId: string, messageIds: string[], since: string): Promise<void>;
  remove(userId: string, messageIds: string[]): Promise<void>;
}

export class InMemoryHeldStore implements HeldStore {
  private readonly users = new Map<string, Map<string, HeldMessage>>();

  async add(userId: string, held: HeldMessage): Promise<void> {
    const messages = this.users.get(userId) ?? new Map<string, HeldMessage>();
    if (!messages.has(held.message.id)) messages.set(held.message.id, held);
    this.users.set(userId, messages);
  }
  async list(userId: string): Promise<HeldMessage[]> {
    return [...(this.users.get(userId)?.values() ?? [])];
  }
  async userIds(): Promise<string[]> {
    return [...this.users].filter(([, messages]) => messages.size > 0).map(([userId]) => userId);
  }
  async defer(userId: string, messageIds: string[], since: string): Promise<void> {
    for (const id of messageIds) {
      const held = this.users.get(userId)?.get(id);
      if (held) this.users.get(userId)!.set(id, { ...held, since });
    }
  }
  async remove(userId: string, messageIds: string[]): Promise<void> {
    for (const id of messageIds) this.users.get(userId)?.delete(id);
  }
}
