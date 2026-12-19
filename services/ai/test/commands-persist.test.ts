import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import {
  CommandRouteErrorResponseSchema,
  CustomCommandMutationResponseSchema,
  ListCustomCommandsResponseSchema,
  ListCommandDefinitionsResponseSchema,
  ListSystemCommandsResponseSchema,
  SETTINGS,
} from "@my-wife/contracts";
import { createApp } from "../src/index";
import { FakeLlmProvider } from "../src/llm";
import { createStrictSettingsReader } from "../src/settings";

const config = loadConfig({
  SESSION_SECRET: "x".repeat(32),
  LOG_LEVEL: "silent",
  UI_LANGUAGE: "en",
});

const eli5 = {
  kind: "prompt",
  name: "eli5",
  aliases: [],
  description: { vi: "mo ta", en: "Explain things simply" },
  enabled: true,
  template: "Explain: {text}",
};

/** Stands in for identity: one value map shared by every app instance ("restart"). */
function fakeIdentity() {
  const values = new Map<string, unknown>();
  const writes: Array<{ key: string; value: unknown }> = [];
  return {
    writes,
    readSettings: async (userId: string) => ({
      "commands.custom": SETTINGS["commands.custom"].default,
      "commands.overrides": SETTINGS["commands.overrides"].default,
      ...Object.fromEntries(
        [...values]
          .filter(([k]) => k.startsWith(`${userId}|`))
          .map(([k, v]) => [k.slice(userId.length + 1), v]),
      ),
    }),
    writeSetting: async (userId: string, key: string, value: unknown) => {
      writes.push({ key, value });
      values.set(`${userId}|${key}`, value);
    },
  };
}

async function start(identity: ReturnType<typeof fakeIdentity>, extra: object = {}) {
  const provider = new FakeLlmProvider({ reply: () => ({ text: "ok", toolCalls: [] }) });
  return createApp(config, { provider, ...identity, ...extra });
}

describe("own commands persist in the settings registry (B-39)", () => {
  it("are still listed after the service restarts", async () => {
    const identity = fakeIdentity();
    const first = await start(identity);
    expect(
      (await first.inject({ method: "POST", url: "/commands/custom", payload: eli5 })).statusCode,
    ).toBe(201);
    const second = await start(identity);
    const res = await second.inject({ method: "GET", url: "/commands/custom" });
    expect(
      ListCustomCommandsResponseSchema.parse(res.json()).data.custom.map((c) => c.name),
    ).toEqual(["eli5"]);
    expect(identity.writes.map((w) => w.key)).toEqual(["commands.custom"]);
  });

  it("seeds the canvas sample /hop for a user with nothing stored", async () => {
    const identity = fakeIdentity();
    const app = await start(identity, { seedSampleCommands: true });
    const res = await app.inject({ method: "GET", url: "/commands/custom" });
    expect(res.json().data.custom.map((c: { name: string }) => c.name)).toEqual(["hop"]);
    // The canvas sample is a prompt command whose template keeps the {text} slot.
    expect(res.json().data.custom[0]).toMatchObject({
      kind: "prompt",
      enabled: true,
      template: "Tóm tắt cuộc họp này thành 3 ý chính và việc cần làm: {text}",
    });
    const again = await start(identity, { seedSampleCommands: true });
    const list = await again.inject({ method: "GET", url: "/commands/custom" });
    expect(list.json().data.custom).toHaveLength(1);
  });
});

describe("PUT /commands/custom/:name (B-34)", () => {
  it("edits a command in one write and the next chat message uses it", async () => {
    const identity = fakeIdentity();
    const app = await start(identity);
    await app.inject({ method: "POST", url: "/commands/custom", payload: eli5 });
    identity.writes.length = 0;
    const res = await app.inject({
      method: "PUT",
      url: "/commands/custom/eli5",
      payload: { ...eli5, template: "Simply: {text}" },
    });
    expect(res.statusCode).toBe(200);
    expect(CustomCommandMutationResponseSchema.safeParse(res.json()).success).toBe(true);
    expect(identity.writes).toHaveLength(1);
    const list = await app.inject({ method: "GET", url: "/commands/custom" });
    expect(list.json().data.custom[0].template).toBe("Simply: {text}");
  });

  it("switches a command off and on, and renames", async () => {
    const identity = fakeIdentity();
    const app = await start(identity);
    await app.inject({ method: "POST", url: "/commands/custom", payload: eli5 });
    await app.inject({
      method: "PUT",
      url: "/commands/custom/eli5",
      payload: { ...eli5, enabled: false },
    });
    let list = await app.inject({ method: "GET", url: "/commands/custom" });
    expect(list.json().data.custom[0].enabled).toBe(false);
    await app.inject({
      method: "PUT",
      url: "/commands/custom/eli5",
      payload: { ...eli5, name: "simple" },
    });
    list = await app.inject({ method: "GET", url: "/commands/custom" });
    expect(list.json().data.custom.map((c: { name: string }) => c.name)).toEqual(["simple"]);
  });

  it("answers 404, 400 and 422 with the error schema and saves nothing", async () => {
    const identity = fakeIdentity();
    const app = await start(identity);
    await app.inject({ method: "POST", url: "/commands/custom", payload: eli5 });
    await app.inject({
      method: "POST",
      url: "/commands/custom",
      payload: { ...eli5, name: "other" },
    });
    identity.writes.length = 0;
    const missing = await app.inject({
      method: "PUT",
      url: "/commands/custom/nope",
      payload: eli5,
    });
    const bad = await app.inject({
      method: "PUT",
      url: "/commands/custom/eli5",
      payload: { kind: "prompt" },
    });
    const clash = await app.inject({
      method: "PUT",
      url: "/commands/custom/eli5",
      payload: { ...eli5, name: "other" },
    });
    expect([missing.statusCode, bad.statusCode, clash.statusCode]).toEqual([404, 400, 422]);
    expect(missing.json().error).toBe("not_found");
    expect(clash.json().error).toBe("duplicate_name");
    for (const r of [missing, bad, clash])
      expect(CommandRouteErrorResponseSchema.safeParse(r.json()).success).toBe(true);
    expect(identity.writes).toEqual([]);
  });
});

describe("response schemas of the other routes (G-C1)", () => {
  it("POST, try and DELETE answer with the mutation schema; a missing delete with the error schema", async () => {
    const app = await start(fakeIdentity());
    const created = await app.inject({ method: "POST", url: "/commands/custom", payload: eli5 });
    const tried = await app.inject({
      method: "POST",
      url: "/commands/custom/try",
      payload: { ...eli5, name: "x" },
    });
    const deleted = await app.inject({ method: "DELETE", url: "/commands/custom/eli5" });
    for (const r of [created, tried, deleted])
      expect(CustomCommandMutationResponseSchema.safeParse(r.json()).success).toBe(true);
    const gone = await app.inject({ method: "DELETE", url: "/commands/custom/eli5" });
    expect(gone.statusCode).toBe(404);
    expect(CommandRouteErrorResponseSchema.safeParse(gone.json()).success).toBe(true);
  });
});

describe("GET /commands/system (B-40)", () => {
  it("lists every built-in command with its group", async () => {
    const app = await start(fakeIdentity());
    const res = await app.inject({ method: "GET", url: "/commands/system" });
    const body = ListSystemCommandsResponseSchema.parse(res.json());
    const byName = Object.fromEntries(body.data.commands.map((c) => [c.name, c]));
    expect(body.data.commands).toHaveLength(24);
    expect(byName.help).toMatchObject({
      group: "control",
      aliases: ["tro_giup"],
      descriptionKey: "commands.desc.help",
      enabled: true,
    });
    expect(byName.spend?.group).toBe("capture");
    expect(byName.today?.group).toBe("summary");
    expect(byName.tired?.group).toBe("mood");
    expect(byName.reason?.group).toBe("rules");
  });

  it("shows a command switched off by an override", async () => {
    const identity = fakeIdentity();
    await identity.writeSetting("local", "commands.overrides", [
      { commandId: "quiet", enabled: false },
    ]);
    const app = await start(identity);
    const res = await app.inject({ method: "GET", url: "/commands/system" });
    expect(res.json().data.commands.find((c: { id: string }) => c.id === "quiet").enabled).toBe(
      false,
    );
  });
});

describe("failed settings reads never overwrite commands", () => {
  it("load and save throw and write nothing when identity cannot be read", async () => {
    const identity = fakeIdentity();
    const app = await start(identity, {
      readSettings: async () => {
        throw new Error("down");
      },
      seedSampleCommands: true,
    });
    const list = await app.inject({ method: "GET", url: "/commands/custom" });
    const post = await app.inject({ method: "POST", url: "/commands/custom", payload: eli5 });
    expect(list.statusCode).toBe(500);
    expect(post.statusCode).toBe(500);
    expect(identity.writes).toEqual([]);
  });

  it("the strict reader throws on a non-OK reply", async () => {
    const read = createStrictSettingsReader(
      "http://id",
      async () => new Response("{}", { status: 503 }),
    );
    await expect(read("u1")).rejects.toThrow();
  });
});

describe("GET /commands/definitions (B-106)", () => {
  it("lists built-ins and the user's own commands in registry order", async () => {
    const app = await start(fakeIdentity());
    await app.inject({ method: "POST", url: "/commands/custom", payload: eli5 });
    const res = await app.inject({ method: "GET", url: "/commands/definitions" });
    const body = ListCommandDefinitionsResponseSchema.parse(res.json());
    const names = body.data.commands.map((c) => c.name);
    expect(names).toContain("help");
    expect(names).toContain("eli5");
    expect(names.indexOf("help")).toBeLessThan(names.indexOf("eli5"));
    expect(body.data.commands.find((c) => c.name === "help")).toMatchObject({
      builtin: true,
      enabled: true,
      descriptionKey: "commands.desc.help",
    });
  });
});
