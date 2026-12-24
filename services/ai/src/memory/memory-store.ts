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

export interface MemoryVector {
  memoryId: string;
  vector: number[];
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
  /** Ids of this user's memories that have a vector of this embedding model. */
  embedded(userId: string, model: string): Promise<Set<string>>;
  saveEmbeddings(userId: string, model: string, vectors: readonly MemoryVector[]): Promise<void>;
  /** This user's memories with a vector of `model`, closest to `vector` first. */
  nearest(userId: string, model: string, vector: readonly number[]): Promise<string[]>;
}

function cosine(a: readonly number[], b: readonly number[]): number {
  let dot = 0;
  let aa = 0;
  let bb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * (b[i] ?? 0);
    aa += a[i]! ** 2;
    bb += (b[i] ?? 0) ** 2;
  }
  return dot / (Math.sqrt(aa * bb) || 1);
}

export class InMemoryMemoryStore implements MemoryStore {
  private rows: MemoryRecord[] = [];
  /** Vectors by model, then memory id. */
  private readonly vectors = new Map<string, Map<string, number[]>>();

  async embedded(userId: string, model: string): Promise<Set<string>> {
    const known = this.vectors.get(model);
    return new Set((await this.list(userId)).filter((r) => known?.has(r.id)).map((r) => r.id));
  }

  async saveEmbeddings(userId: string, model: string, vectors: readonly MemoryVector[]) {
    const own = new Set((await this.list(userId)).map((r) => r.id));
    const known = this.vectors.get(model) ?? new Map<string, number[]>();
    for (const v of vectors) if (own.has(v.memoryId)) known.set(v.memoryId, v.vector);
    this.vectors.set(model, known);
  }

  async nearest(userId: string, model: string, vector: readonly number[]): Promise<string[]> {
    const known = this.vectors.get(model);
    return (await this.list(userId))
      .flatMap((r) => {
        const v = known?.get(r.id);
        return v ? [{ id: r.id, similarity: cosine(v, vector) }] : [];
      })
      .sort((a, b) => b.similarity - a.similarity)
      .map((r) => r.id);
  }

  async add(input: Omit<MemoryRecord, "id"> & { id?: string }): Promise<MemoryRecord> {
    const row: MemoryRecord = { ...input, id: input.id ?? randomUUID() };
    this.rows.push(row);
    return row;
  }

  async remove(userId: string, id: string): Promise<boolean> {
    for (const known of this.vectors.values()) {
      if (this.rows.some((r) => r.userId === userId && r.id === id)) known.delete(id);
    }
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
