import { randomUUID } from "node:crypto";
/**
 * `model_proposal` is service-local: an unconfirmed LLM proposal. It is never announced and never
 * placed in a prompt until confirmed (follow-up #240). The other values match the contracts enum.
 */
export type MemorySource = "user_answer" | "tool_call" | "user_edit" | "model_proposal" | "summary";

export interface MemoryRecord {
  id: string;
  userId: string;
  fact: string;
  source: MemorySource;
  createdAt: Date;
}

/** Port for memory storage; the Drizzle table comes with the persistence issue. */
export interface MemoryStore {
  add(input: Omit<MemoryRecord, "id"> & { id?: string }): Promise<MemoryRecord>;
  /** All memories of one user, newest first. */
  list(userId: string): Promise<MemoryRecord[]>;
  /** Replaces fact and source of one memory of this user, keeping the rest; null when none. */
  update(
    userId: string,
    id: string,
    changes: Pick<MemoryRecord, "fact" | "source">,
  ): Promise<MemoryRecord | null>;
  /** Deletes one memory of this user; false when it does not exist or belongs to someone else. */
  remove(userId: string, id: string): Promise<boolean>;
}

export class InMemoryMemoryStore implements MemoryStore {
  private rows: MemoryRecord[] = [];

  async add(input: Omit<MemoryRecord, "id"> & { id?: string }): Promise<MemoryRecord> {
    const row: MemoryRecord = { ...input, id: input.id ?? randomUUID() };
    this.rows.push(row);
    return row;
  }

  async remove(userId: string, id: string): Promise<boolean> {
    const before = this.rows.length;
    this.rows = this.rows.filter((r) => !(r.userId === userId && r.id === id));
    return this.rows.length < before;
  }

  async update(
    userId: string,
    id: string,
    changes: Pick<MemoryRecord, "fact" | "source">,
  ): Promise<MemoryRecord | null> {
    const row = this.rows.find((r) => r.userId === userId && r.id === id);
    if (!row) return null;
    Object.assign(row, changes);
    return { ...row };
  }

  async list(userId: string): Promise<MemoryRecord[]> {
    return this.rows
      .filter((r) => r.userId === userId)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  }
}
