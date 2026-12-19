import {
  DeleteMemoryResponseSchema,
  ListMemoriesResponseSchema,
  UpdateMemoryResponseSchema,
  type Memory,
} from "@my-wife/contracts";

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

const MEMORIES_URL = "/api/ai/memories";

export type MemoriesResult =
  { status: "ready"; memories: Memory[]; maxFactLength: number } | { status: "error" };

/** Reads the confirmed facts (newest first) and the fact length limit from the ai service. */
export async function loadMemories(doFetch: FetchLike = fetch): Promise<MemoriesResult> {
  try {
    const res = await doFetch(MEMORIES_URL, { cache: "no-store" });
    if (!res.ok) return { status: "error" };
    const parsed = ListMemoriesResponseSchema.safeParse(await res.json());
    if (!parsed.success || !parsed.data.ok) return { status: "error" };
    const { memories, limits } = parsed.data.data;
    return { status: "ready", memories, maxFactLength: limits.maxFactLength };
  } catch {
    return { status: "error" };
  }
}

/** A refusal code without the `ai.` prefix (`memory_blank`), or `failed` for anything else. */
export type MemoryWrite<T = object> = ({ ok: true } & T) | { ok: false; error: string };

function refusal(body: unknown): string {
  const error = (body as { error?: { code?: unknown } } | null)?.error;
  const code = typeof error?.code === "string" ? error.code : "";
  return code.startsWith("ai.") ? code.slice(3) : "failed";
}

/** Replaces the text of one memory; the service sets the source to `user_edit`. */
export async function saveMemory(
  id: string,
  fact: string,
  doFetch: FetchLike = fetch,
): Promise<MemoryWrite<{ memory: Memory }>> {
  try {
    const res = await doFetch(`${MEMORIES_URL}/${encodeURIComponent(id)}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ fact }),
    });
    const body: unknown = await res.json().catch(() => null);
    const parsed = UpdateMemoryResponseSchema.safeParse(body);
    if (res.ok && parsed.success && parsed.data.ok)
      return { ok: true, memory: parsed.data.data.memory };
    return { ok: false, error: refusal(body) };
  } catch {
    return { ok: false, error: "failed" };
  }
}

export async function deleteMemory(id: string, doFetch: FetchLike = fetch): Promise<MemoryWrite> {
  try {
    const res = await doFetch(`${MEMORIES_URL}/${encodeURIComponent(id)}`, { method: "DELETE" });
    const body: unknown = await res.json().catch(() => null);
    const parsed = DeleteMemoryResponseSchema.safeParse(body);
    if (res.ok && parsed.success && parsed.data.ok) return { ok: true };
    return { ok: false, error: refusal(body) };
  } catch {
    return { ok: false, error: "failed" };
  }
}

/** The check before saving: the refusal code the service would give, or null when it is fine. */
export function checkFact(text: string, maxFactLength: number): string | null {
  const trimmed = text.trim();
  if (trimmed.length === 0) return "memory_blank";
  if (trimmed.length > maxFactLength) return "memory_too_long";
  return null;
}

/** `dd/mm/yyyy` in the user's time zone. */
export function formatMemoryDate(iso: string, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  }).formatToParts(new Date(iso));
  const of = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${of("day")}/${of("month")}/${of("year")}`;
}

/** Refusals found before any call: there is nothing to retry. */
export const isValidationCode = (code: string): boolean =>
  code === "memory_blank" || code === "memory_too_long";

/**
 * Runs one write at a time and remembers it for "Try again". A second call while one is
 * running is ignored, so a double click sends one write. `forget` drops the remembered write.
 */
export function createWriteGuard() {
  let running = false;
  let last: (() => Promise<boolean>) | null = null;
  const run = async (write: () => Promise<boolean>): Promise<boolean | null> => {
    if (running) return null;
    last = write;
    running = true;
    try {
      return await write();
    } finally {
      running = false;
    }
  };
  return {
    run,
    retry: () => (last ? run(last) : Promise.resolve(null)),
    forget: () => {
      last = null;
    },
  };
}
