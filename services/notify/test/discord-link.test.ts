import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { SimClock } from "@my-wife/test-kit";
import { createApp } from "../src/app";
import {
  InMemoryDiscordBotStore,
  createDiscordBotService,
  type DiscordBotService,
} from "../src/channels/discord-bots";
import {
  ChannelService,
  InMemoryChannelLinkStore,
  type PhotoHandoff,
  type PublishedEvent,
} from "../src/channels/channel-service";
import {
  APPLICATION_ID,
  InteractionDiscordFake,
  buttonTap,
  ping,
  slashCommand,
} from "./helpers/discord-interaction-fake";

const KEY = Buffer.alloc(32, 7);
const CHANNEL = "555";
const PUBLIC_BASE = "https://notify.example.test";

let fake: InteractionDiscordFake;
let clock: SimClock;
let store: InMemoryDiscordBotStore;
let links: InMemoryChannelLinkStore;
let events: PublishedEvent[];
let logs: string[];
let forwarded: Array<{ userId: string; interaction: unknown }>;
let service: DiscordBotService;
let app: ReturnType<typeof createApp>;

beforeEach(async () => {
  clock = new SimClock("2026-12-15T00:00:00.000Z");
  fake = new InteractionDiscordFake({ clock, token: "SECRET-discord-bot-token" });
  await fake.start();
  store = new InMemoryDiscordBotStore();
  links = new InMemoryChannelLinkStore();
  events = [];
  logs = [];
  forwarded = [];
  service = createDiscordBotService({
    store,
    links,
    secretKey: KEY,
    discordBaseUrl: fake.url,
    publicBaseUrl: PUBLIC_BASE,
    clock,
    locale: "en",
    publish: async (e) => void events.push(e),
    onLinkedUpdate: async (userId, interaction) => void forwarded.push({ userId, interaction }),
    log: (line) => logs.push(line),
  });
  app = createApp(loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" }), {
    discordBots: service,
  });
});
afterEach(async () => {
  await app.close();
  await fake.stop();
});

const creds = () => ({
  botToken: fake.token,
  applicationId: APPLICATION_ID,
  publicKey: fake.publicKey,
});

async function connect(userId = "u1", payload: object = creds()) {
  return app.inject({
    method: "POST",
    url: "/channels/discord",
    headers: { "x-user-id": userId },
    payload,
  });
}

async function post(path: string, body: unknown, opts: Parameters<typeof fake.signed>[1] = {}) {
  const { headers, payload } = fake.signed(body, opts);
  return app.inject({ method: "POST", url: path, headers, payload });
}

async function connected(userId = "u1") {
  const { data } = (await connect(userId)).json();
  return { path: new URL(data.interactionsUrl).pathname };
}

const linkCommand = (channelId = CHANNEL) => slashCommand("link", { channelId });

const confirm = (code: string, userId = "u1", target = app) =>
  target.inject({
    method: "POST",
    url: "/channels/discord/confirm",
    headers: { "x-user-id": userId },
    payload: { code },
  });

const status = () =>
  app.inject({ method: "GET", url: "/channels/discord", headers: { "x-user-id": "u1" } });

const codeIn = (content: string) => /\b\d{6}\b/.exec(content)![0];

/** Runs `/link` and returns the code the bot replied with. */
async function askCode(path: string, channelId = CHANNEL) {
  const res = await post(path, linkCommand(channelId));
  return codeIn(res.json().data.content);
}

const wrongFor = (code: string) => (code === "000000" ? "000001" : "000000");

describe("per-user Discord bot link", () => {
  it("returns the interactions URL without a code and registers link without options", async () => {
    const res = await connect();
    expect(res.statusCode).toBe(201);
    const { data } = res.json();
    expect(Object.keys(data).sort()).toEqual(["applicationId", "interactionsUrl"]);
    expect(data.interactionsUrl).toMatch(
      new RegExp(`^${PUBLIC_BASE}/webhooks/discord/[A-Za-z0-9_-]{32,}$`),
    );
    const commands = fake.commandRegistrations.at(-1)!.commands;
    expect(commands.map((c) => c.name)).toEqual(expect.arrayContaining(["link", "photo"]));
    expect(commands.find((c) => c.name === "link")!.options ?? []).toEqual([]);
  });

  it("replies to /link with a six-digit code that only the invoker sees", async () => {
    const { path } = await connected();
    const res = await post(path, linkCommand());
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ type: 4, data: { flags: 64 } });
    expect(res.json().data.content).toMatch(/\b\d{6}\b/);
    expect((await status()).json().data).toMatchObject({ connected: true, linked: false });
    expect((await status()).body).not.toContain(codeIn(res.json().data.content));
    expect(events).toHaveLength(0);
  });

  it("links the channel of the code when it is confirmed and emits channel.linked", async () => {
    const { path } = await connected();
    const res = await confirm(await askCode(path));
    expect(res.json()).toEqual({ ok: true, data: { linked: true } });
    expect(links.findByUser("u1", "discord")?.externalId).toBe(CHANNEL);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      name: "channel.linked",
      payload: { channel: "discord" },
      context: { userId: "u1", channel: "discord", externalId: CHANNEL },
    });
    expect(fake.lastBotMessage(CHANNEL)?.text).toBe("Your bot is connected.");
    expect((await status()).json().data).toMatchObject({ connected: true, linked: true });
  });

  it("answers a signed ping with a pong", async () => {
    const { path } = await connected();
    const res = await post(path, ping());
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ type: 1 });
  });

  it("refuses a bad, foreign or stale signature and a tampered body", async () => {
    const { path } = await connected();
    const body = linkCommand();

    const foreign = await post(path, body, { key: InteractionDiscordFake.strangerKey() });
    expect(foreign.statusCode).toBe(401);

    const signed = fake.signed(body);
    const tampered = await app.inject({
      method: "POST",
      url: path,
      headers: signed.headers,
      payload: signed.payload.replace(CHANNEL, "666"),
    });
    expect(tampered.statusCode).toBe(401);

    const otherTime = fake.signed(body);
    const wrongTimestamp = await app.inject({
      method: "POST",
      url: path,
      headers: { ...otherTime.headers, "x-signature-timestamp": "1" },
      payload: otherTime.payload,
    });
    expect(wrongTimestamp.statusCode).toBe(401);

    const missing = await app.inject({ method: "POST", url: path, payload: body });
    expect(missing.statusCode).toBe(401);

    const garbage = await app.inject({
      method: "POST",
      url: path,
      headers: { ...otherTime.headers, "x-signature-ed25519": "zz" },
      payload: otherTime.payload,
    });
    expect(garbage.statusCode).toBe(401);

    expect(links.findByUser("u1", "discord")).toBeUndefined();
    expect(events).toHaveLength(0);
  });

  it("refuses a request whose timestamp is too old even when it is signed", async () => {
    const { path } = await connected();
    const res = await post(path, linkCommand(), { timestamp: "1000" });
    expect(res.statusCode).toBe(401);
    expect(res.body).not.toMatch(/\b\d{6}\b/);
  });

  it("refuses a wrong, expired or replayed code and does not link", async () => {
    const { path } = await connected();
    const code = await askCode(path);
    const bad = await confirm(wrongFor(code));
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.code).toBe("notify.invalid_code");

    await clock.advanceTo("2026-12-15T01:00:00.000Z");
    expect((await confirm(code)).json().error.code).toBe("notify.code_expired");
    expect(links.findByUser("u1", "discord")).toBeUndefined();
    expect(events).toHaveLength(0);

    const next = await askCode(path);
    expect((await confirm(next)).statusCode).toBe(200);
    expect((await confirm(next)).statusCode).toBe(400);
    expect(events).toHaveLength(1);
  });

  it("locks a code after five wrong attempts", async () => {
    const { path } = await connected();
    const code = await askCode(path);
    for (let i = 0; i < 5; i += 1) await confirm(wrongFor(code));
    expect((await confirm(code)).statusCode).toBe(429);
    expect(links.findByUser("u1", "discord")).toBeUndefined();
  });

  it("answers 404 for an unknown webhook secret", async () => {
    await connected();
    const res = await post("/webhooks/discord/not-a-real-secret", ping());
    expect(res.statusCode).toBe(404);
  });

  it("rejects credentials Discord does not accept without echoing them", async () => {
    const res = await connect("u1", { ...creds(), botToken: "wrong-token-value" });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("notify.invalid_bot");
    expect(res.body).not.toContain("wrong-token-value");
    expect(store.dump()).toHaveLength(0);
  });

  it("refuses a public key that is not the application's, so /link cannot be forged", async () => {
    const own = new InteractionDiscordFake({ clock }).publicKey;
    const res = await connect("u1", { ...creds(), publicKey: own });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("notify.invalid_bot");
    expect(store.dump()).toHaveLength(0);
  });

  it("accepts the application's public key in upper case", async () => {
    const res = await connect("u1", { ...creds(), publicKey: fake.publicKey.toUpperCase() });
    expect(res.statusCode).toBe(201);
  });

  it("rejects an application id that does not belong to the token and malformed fields", async () => {
    expect((await connect("u1", { ...creds(), applicationId: "123" })).statusCode).toBe(400);
    expect((await connect("u1", { ...creds(), applicationId: "abc" })).statusCode).toBe(400);
    expect((await connect("u1", { ...creds(), publicKey: "nothex" })).statusCode).toBe(400);
    expect((await connect("u1", { botToken: fake.token })).statusCode).toBe(400);
    expect(store.dump()).toHaveLength(0);
  });

  it("requires a user", async () => {
    const res = await app.inject({ method: "POST", url: "/channels/discord", payload: creds() });
    expect(res.statusCode).toBe(401);
  });
});

describe("interactions of a linked channel", () => {
  async function linked() {
    const { path } = await connected();
    await confirm(await askCode(path));
    return path;
  }

  it("hands a check-in button tap to the shared handling and acknowledges it", async () => {
    const path = await linked();
    const tap = buttonTap("q1:done");
    const res = await post(path, tap);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ type: 6 });
    expect(forwarded).toEqual([{ userId: "u1", interaction: tap }]);
  });

  it("hands a photo command with an attachment option to the shared handling", async () => {
    const path = await linked();
    const cmd = slashCommand("photo", {
      options: [{ name: "file", type: 11, value: "att1" }],
      attachments: { att1: { url: "https://cdn.discordapp.com/attachments/1/2/wake.jpg" } },
    });
    const res = await post(path, cmd);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ type: 4, data: { flags: 64 } });
    expect(forwarded).toHaveLength(1);
  });

  it("does not hand anything over for a chat that was never linked", async () => {
    const { path } = await connected();
    const res = await post(path, buttonTap("q1:done"));
    expect(res.statusCode).toBe(200);
    expect(forwarded).toHaveLength(0);
  });

  it("is unlinked after new credentials until the new code is confirmed", async () => {
    const path = await linked();
    const { path: newPath } = await connected();
    expect(newPath).not.toBe(path);
    expect((await status()).json().data.linked).toBe(false);
    await confirm(await askCode(newPath, "888"));
    expect(links.findByUser("u1", "discord")?.externalId).toBe("888");
    expect(events.map((e) => e.name)).toEqual(["channel.linked", "channel.linked"]);
  });
});

describe("bot credential protection", () => {
  it("stores the token encrypted and never returns or logs it", async () => {
    const connectRes = await connect();
    const { data } = connectRes.json();
    const path = new URL(data.interactionsUrl).pathname;
    const code = await askCode(path);
    const confirmRes = await confirm(code);
    const read = await status();

    for (const body of [connectRes.body, confirmRes.body, read.body]) {
      expect(body).not.toContain("SECRET-discord-bot-token");
      expect(body).not.toContain(code);
    }
    expect(read.body).not.toContain(data.interactionsUrl);
    const persisted = JSON.stringify(store.dump());
    expect(persisted).not.toContain("SECRET-discord-bot-token");
    expect(persisted).not.toContain(path.split("/").at(-1)!);
    expect(logs.join("\n")).not.toContain("SECRET-discord-bot-token");
    expect(logs.join("\n")).not.toContain(code);
    expect(JSON.stringify(events)).not.toContain("SECRET-discord-bot-token");
  });

  it("sends with the decrypted token over plain HTTPS calls", async () => {
    const { path } = await connected();
    await confirm(await askCode(path));
    const channel = await service.channelFor("u1");
    await channel!.send(CHANNEL, {
      id: "m1",
      class: "urgent",
      message: { key: "notify.test_message", params: {} },
      locale: "en",
      sourceService: "monitor",
      isWakeUp: false,
      createdAt: "2026-12-15T00:00:00.000Z",
    });
    expect(fake.lastBotMessage(CHANNEL)?.text).toBe("Notification channel connected.");
  });
});

describe("handling of interactions through the webhook path", () => {
  const message = {
    id: "m1",
    class: "urgent" as const,
    message: { key: "notify.test_message", params: {} },
    locale: "en" as const,
    sourceService: "monitor" as const,
    isWakeUp: true,
    createdAt: "2026-12-15T00:00:00.000Z",
  };

  /** Wires the shared handling the way the host does: interactions go to the user's channel. */
  async function wired() {
    const photos: PhotoHandoff[] = [];
    const handled: PublishedEvent[] = [];
    const { path } = await connected();
    const viaService = createDiscordBotService({
      store,
      links,
      secretKey: KEY,
      discordBaseUrl: fake.url,
      publicBaseUrl: PUBLIC_BASE,
      clock,
      locale: "en",
      publish: async () => {},
      onLinkedUpdate: async (userId, interaction) => {
        const channel = (await viaService.channelFor(userId))!;
        await new ChannelService({
          channels: [channel],
          links,
          publish: async (e) => void handled.push(e),
          onPhoto: async (p) => void photos.push(p),
        }).handleUpdate("discord", interaction);
      },
    });
    const target = createApp(loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" }), {
      discordBots: viaService,
    });
    const link = async () => {
      const { headers, payload } = fake.signed(linkCommand());
      const res = await target.inject({ method: "POST", url: path, headers, payload });
      await confirm(codeIn(res.json().data.content), "u1", target);
    };
    return { link, path, photos, handled, viaService, target };
  }

  const send = async (target: ReturnType<typeof createApp>, path: string, body: unknown) => {
    const { headers, payload } = fake.signed(body);
    return target.inject({ method: "POST", url: path, headers, payload });
  };

  it("matches a /photo interaction to the photo request made earlier", async () => {
    const { link, path, photos, viaService, target } = await wired();
    try {
      await link();
      const channel = (await viaService.channelFor("u1"))!;
      await channel.sendPhotoRequest(CHANNEL, message, "challenge-7");
      const attachment = fake.injectPhoto(CHANNEL, "d-user", new Uint8Array([9, 8, 7]));
      await send(
        target,
        path,
        slashCommand("photo", {
          channelId: CHANNEL,
          options: [{ name: "file", type: 11, value: "att1" }],
          attachments: { att1: { url: attachment.url } },
        }),
      );
      expect(photos).toHaveLength(1);
      expect(photos[0]).toMatchObject({ userId: "u1", challengeId: "challenge-7" });
      expect(Array.from(photos[0]!.bytes)).toEqual([9, 8, 7]);
    } finally {
      await target.close();
    }
  });

  it("ignores a signed interaction from a channel that is not the linked one", async () => {
    const { link, path, photos, handled, target } = await wired();
    try {
      await link();
      const attachment = fake.injectPhoto("999", "d-user", new Uint8Array([1]));
      const res = await send(
        target,
        path,
        slashCommand("photo", {
          channelId: "999",
          options: [{ name: "file", type: 11, value: "att1" }],
          attachments: { att1: { url: attachment.url } },
        }),
      );
      await send(target, path, buttonTap("q1:done", { channelId: "999" }));
      expect(res.statusCode).toBe(200);
      expect(photos).toHaveLength(0);
      expect(handled).toHaveLength(0);
    } finally {
      await target.close();
    }
  });
});
