import type { MoodTag } from "@my-wife/contracts";
import { randomUUID } from "node:crypto";

export interface ConversationTurn {
  /** Mood tag of a `/happy`-style message; shapes the reply only. */
  mood?: MoodTag;
  id: string;
  userId: string;
  role: "user" | "assistant";
  text: string;
  at: Date;
}

/** Port for conversation turns. */
export interface ConversationStore {
  append(input: Omit<ConversationTurn, "id">): Promise<ConversationTurn>;
  /** Turns not yet compacted into a summary, oldest first; only the newest `limit` when given. */
  listActive(userId: string, limit?: number): Promise<ConversationTurn[]>;
  /** Users that have at least one active turn. */
  usersWithTurns(): Promise<string[]>;
  /** Removes the given turns, once their summary is stored. */
  compact(userId: string, turnIds: readonly string[]): Promise<void>;
}

export class InMemoryConversationStore implements ConversationStore {
  private turns: ConversationTurn[] = [];

  async append(input: Omit<ConversationTurn, "id">): Promise<ConversationTurn> {
    const turn = { ...input, id: randomUUID() };
    this.turns.push(turn);
    return turn;
  }

  async listActive(userId: string, limit?: number): Promise<ConversationTurn[]> {
    const own = this.turns.filter((t) => t.userId === userId);
    return limit === undefined ? own : own.slice(-limit);
  }

  async usersWithTurns(): Promise<string[]> {
    return [...new Set(this.turns.map((t) => t.userId))];
  }

  async compact(userId: string, turnIds: readonly string[]): Promise<void> {
    const ids = new Set(turnIds);
    this.turns = this.turns.filter((t) => t.userId !== userId || !ids.has(t.id));
  }
}
