import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { SETTINGS, validateSettingValue } from "@my-wife/contracts";
import { createApp, SESSION_COOKIE } from "../src/index";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const MIB = 1024 * 1024;
const maxFileMb = SETTINGS["evidence.max_file_mb"].default as number;
const ANSWER = "/api/faults/f1/answer";

type Call = { url: string; headers: Record<string, string>; body?: string };
function setup({ rulesDown = false, gate = Promise.resolve() } = {}) {
  const calls: Call[] = [];
  const fetchFn = (async (url: string, init: RequestInit = {}) => {
    if (url === "http://identity/sessions/verify") {
      return JSON.parse(String(init.body)).token === "good"
        ? Response.json({ ok: true, data: { user: { id: "u1", role: "user" } } })
        : Response.json({ ok: false }, { status: 401 });
    }
    if (rulesDown) throw new Error("down");
    calls.push({
      url,
      headers: (init.headers ?? {}) as Record<string, string>,
      body: init.body ? await new Response(init.body).text() : undefined,
    });
    await gate;
    return Response.json({ ok: true, data: { seen: 1 } });
  }) as unknown as typeof fetch;
  const app = createApp(
    config,
    {},
    {
      fetch: fetchFn,
      upstreams: {
        identity: "http://identity",
        budget: "http://budget",
        schedule: "http://schedule",
        rules: "http://rules",
      },
    },
  );
  return { app, calls };
}

/** An answer as the web sends it, with one file of `bytes` bytes. */
const answer = (bytes: number) =>
  JSON.stringify({
    reasonText: "meeting ran late",
    evidenceKind: "calendar_screenshot",
    files: [
      {
        name: "proof.png",
        mimeType: "image/png",
        dataBase64: Buffer.alloc(bytes).toString("base64"),
      },
    ],
  });

const post = (
  app: ReturnType<typeof setup>["app"],
  url: string,
  payload: string,
  token: string | null = "good",
  contentType = "application/json",
) =>
  app.inject({
    method: "POST",
    url,
    payload,
    headers: { "content-type": contentType },
    cookies: token ? { [SESSION_COOKIE]: token } : {},
  });

describe("gateway evidence upload", () => {
  it.each([
    ["above the general body limit", MIB],
    ["of evidence.max_file_mb", maxFileMb * MIB],
  ])("passes a file %s to rules unchanged", async (_name, bytes) => {
    const { app, calls } = setup();
    const body = answer(bytes);
    const res = await post(app, ANSWER, body);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, data: { seen: 1 } });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("http://rules/faults/f1/answer");
    expect(calls[0]?.headers["x-user-id"]).toBe("u1");
    expect(calls[0]?.headers["x-user-role"]).toBe("user");
    expect(calls[0]?.body === body).toBe(true);
  });

  it("passes the largest answer the settings allow: 4 files at the largest size (#1821)", async () => {
    let largestMb = 1;
    while (validateSettingValue("evidence.max_file_mb", largestMb + 1).success) largestMb += 1;
    const { app, calls } = setup();
    const dataBase64 = Buffer.alloc(largestMb * MIB).toString("base64");
    const file = { name: "proof.png", mimeType: "image/png", dataBase64 };
    // 4 is the default of the deployment setting `EVIDENCE_MAX_FILES` of rules.
    const body = JSON.stringify({ reasonRef: null, files: [file, file, file, file] });
    const res = await post(app, ANSWER, body);
    expect(res.statusCode).toBe(200);
    expect(calls[0]?.body === body).toBe(true);
  });

  it("refuses a body over the transport limit of rules", async () => {
    const { app, calls } = setup();
    const res = await post(app, ANSWER, "x".repeat(54 * MIB + 1));
    expect(res.statusCode).toBe(413);
    expect(calls).toHaveLength(0);
  });

  it.each([
    ["no session", null],
    ["an invalid session", "bad"],
  ])("answers 401 to %s before reading the body", async (_name, token) => {
    const { app, calls } = setup();
    // Over every limit: a 413 here would mean the body was read for an unknown sender.
    const res = await post(app, ANSWER, "x".repeat(54 * MIB + 1), token);
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ ok: false, error: { code: "gateway.unauthorized" } });
    expect(calls).toHaveLength(0);
  });

  it.each([
    "/api/faults/f1",
    "/api/faults/f1/answer/extra",
    "/api/faults/answer",
    "/api/contracts",
    "/api/budget/expenses",
    "/api/settings",
  ])("keeps the general body limit on POST %s", async (url) => {
    const { app, calls } = setup();
    const res = await post(app, url, answer(MIB));
    expect(res.statusCode).toBe(413);
    expect(calls).toHaveLength(0);
  });

  it("accepts only JSON", async () => {
    const { app, calls } = setup();
    const res = await post(app, ANSWER, answer(10), "good", "text/plain");
    expect(res.statusCode).toBe(415);
    expect(calls).toHaveLength(0);
  });

  it("rejects an encoded slash in the fault id", async () => {
    const { app, calls } = setup();
    const res = await post(app, "/api/faults/a%2Fb/answer", answer(10));
    expect(res.statusCode).toBe(400);
    expect(calls).toHaveLength(0);
  });

  it("answers 502 when rules is unreachable", async () => {
    const { app } = setup({ rulesDown: true });
    const res = await post(app, ANSWER, answer(10));
    expect(res.statusCode).toBe(502);
  });
});

describe("gateway evidence upload memory budget", () => {
  const big = answer(22 * MIB); // about 29 MiB of body: two do not fit in 54 MiB

  function held() {
    let open = () => {};
    const gate = new Promise<void>((resolve) => (open = resolve));
    return { gate, open };
  }
  const reached = async (calls: Call[], count: number) => {
    while (calls.length < count) await new Promise((resolve) => setTimeout(resolve, 5));
  };

  it("refuses an upload that does not fit while others are in flight, then takes it", async () => {
    const { gate, open } = held();
    const { app, calls } = setup({ gate });
    const first = post(app, ANSWER, big).then((res) => res.statusCode);
    await reached(calls, 1);

    const second = await post(app, ANSWER, big);
    expect(second.statusCode).toBe(503);
    expect(second.json()).toEqual({ ok: false, error: { code: "gateway.busy" } });
    expect(second.headers["retry-after"]).toBeDefined();

    const small = post(app, ANSWER, answer(MIB)).then((res) => res.statusCode);
    await reached(calls, 2);
    open();
    expect(await first).toBe(200);
    expect(await small).toBe(200);
    expect((await post(app, ANSWER, big)).statusCode).toBe(200);
  });

  it("frees the budget when rules fails", async () => {
    const { app } = setup({ rulesDown: true });
    expect((await post(app, ANSWER, big)).statusCode).toBe(502);
    expect((await post(app, ANSWER, big)).statusCode).toBe(502);
  });

  it("frees the budget when the body is refused", async () => {
    const { app } = setup();
    expect((await post(app, ANSWER, big, "good", "text/plain")).statusCode).toBe(415);
    expect((await post(app, ANSWER, big)).statusCode).toBe(200);
  });
});
