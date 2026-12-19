import { describe, expect, it } from "vitest";
import {
  checkFact,
  createWriteGuard,
  deleteMemory,
  formatMemoryDate,
  isRetryable,
  loadMemories,
  saveMemory,
} from "../lib/memory";
import en from "../locales/en.json";
import vi from "../locales/vi.json";

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const memory = {
  id: "m1",
  fact: "Likes green tea",
  source: "user_answer",
  createdAt: "2026-12-17T05:00:00.000Z",
};

describe("loadMemories", () => {
  it("reads the list and the fact length limit from GET /api/ai/memories", async () => {
    const urls: string[] = [];
    const res = await loadMemories((async (url: string) => {
      urls.push(url);
      return json(200, { ok: true, data: { memories: [memory], limits: { maxFactLength: 300 } } });
    }) as never);
    expect(urls).toEqual(["/api/ai/memories"]);
    expect(res).toEqual({ status: "ready", memories: [memory], maxFactLength: 300 });
  });
  it("is an error for a failed call, an invalid body or a network error", async () => {
    expect((await loadMemories((async () => json(500, {})) as never)).status).toBe("error");
    expect(
      (await loadMemories((async () => json(200, { ok: true, data: {} })) as never)).status,
    ).toBe("error");
    expect(
      (
        await loadMemories((async () => {
          throw new Error("down");
        }) as never)
      ).status,
    ).toBe("error");
  });
});

describe("saveMemory and deleteMemory", () => {
  it("PUTs the fact and returns the updated memory", async () => {
    let seen: { url: string; init?: RequestInit } | null = null;
    const updated = { ...memory, fact: "Likes tea", source: "user_edit" };
    const res = await saveMemory("m1", "Likes tea", (async (url: string, init?: RequestInit) => {
      seen = { url, init };
      return json(200, { ok: true, data: { memory: updated } });
    }) as never);
    expect(res).toEqual({ ok: true, memory: updated });
    expect(seen!.url).toBe("/api/ai/memories/m1");
    expect(seen!.init?.method).toBe("PUT");
    expect(JSON.parse(seen!.init?.body as string)).toEqual({ fact: "Likes tea" });
  });
  it("returns the refusal code without the ai. prefix", async () => {
    const res = await saveMemory("m1", "x", (async () =>
      json(409, { ok: false, error: { code: "ai.memory_duplicate" } })) as never);
    expect(res).toEqual({ ok: false, error: "memory_duplicate" });
  });
  it("uses failed for a network error or an unknown body", async () => {
    expect(
      await saveMemory("m1", "x", (async () => {
        throw new Error("down");
      }) as never),
    ).toEqual({ ok: false, error: "failed" });
    expect(await deleteMemory("m1", (async () => json(500, "boom")) as never)).toEqual({
      ok: false,
      error: "failed",
    });
  });
  it("DELETEs the memory", async () => {
    let method = "";
    const res = await deleteMemory("a b", (async (url: string, init?: RequestInit) => {
      method = `${init?.method} ${url}`;
      return json(200, { ok: true, data: {} });
    }) as never);
    expect(res).toEqual({ ok: true });
    expect(method).toBe("DELETE /api/ai/memories/a%20b");
  });
});

describe("checkFact", () => {
  it.each([
    ["  ", 300, "memory_blank"],
    ["x".repeat(301), 300, "memory_too_long"],
    ["x".repeat(300), 300, null],
    ["  Likes tea  ", 300, null],
  ])("%j with limit %i gives %j", (text, limit, code) => {
    expect(checkFact(text, limit)).toBe(code);
  });
});

describe("formatMemoryDate", () => {
  it("shows dd/mm/yyyy in the given time zone", () => {
    expect(formatMemoryDate("2026-12-17T20:00:00.000Z", "Asia/Ho_Chi_Minh")).toBe("18/12/2026");
    expect(formatMemoryDate("2026-12-17T20:00:00.000Z", "UTC")).toBe("17/12/2026");
  });
});

describe("memory locale keys", () => {
  it("exist in both locales", () => {
    for (const key of [
      "settings.section.memory",
      "memory.title",
      "memory.hint",
      "memory.list_label",
      "memory.empty",
      "memory.loading",
      "memory.error",
      "memory.retry",
      "memory.source.user_answer",
      "memory.source.tool_call",
      "memory.source.user_edit",
      "memory.row.edit",
      "memory.row.lock",
      "memory.row.delete",
      "memory.row.fact",
      "memory.error.memory_blank",
      "memory.error.memory_too_long",
      "memory.error.memory_duplicate",
      "memory.error.memory_not_found",
      "memory.error.failed",
    ]) {
      expect((en as Record<string, string>)[key], `en ${key}`).toBeTruthy();
      expect((vi as Record<string, string>)[key], `vi ${key}`).toBeTruthy();
    }
  });
  it("the empty line names /remember", () => {
    expect(en["memory.empty" as never] as string).toContain("/remember");
    expect(vi["memory.empty" as never] as string).toContain("/remember");
  });
});

describe("createWriteGuard", () => {
  it("ignores a second write while one is running", async () => {
    const guard = createWriteGuard();
    let calls = 0;
    let release: (v: boolean) => void = () => undefined;
    const slow = () => {
      calls += 1;
      return new Promise<boolean>((r) => (release = r));
    };
    const first = guard.run(slow);
    expect(await guard.run(slow)).toBeNull();
    release(true);
    expect(await first).toBe(true);
    expect(calls).toBe(1);
  });
  it("retries the last write, and not after forget", async () => {
    const guard = createWriteGuard();
    let calls = 0;
    await guard.run(async () => ++calls > 0 && false);
    await guard.retry();
    expect(calls).toBe(2);
    guard.forget();
    expect(await guard.retry()).toBeNull();
    expect(calls).toBe(2);
  });
});

describe("isRetryable", () => {
  it("is true only for a write that failed, not for a refusal", () => {
    expect(isRetryable("failed")).toBe(true);
    for (const code of ["memory_blank", "memory_too_long", "memory_duplicate", "memory_not_found"])
      expect(isRetryable(code)).toBe(false);
  });
});
