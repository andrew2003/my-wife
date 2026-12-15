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
  return { code: data.code as string, path: new URL(data.interactionsUrl).pathname };
}

const linkCommand = (code: string, channelId = CHANNEL) =>
  slashCommand("link", { channelId, options: [{ name: "code", type: 3, value: code }] });

describe("per-user Discord bot link", () => {
  it("returns a six-digit code and the interactions URL, and registers the slash commands", async () => {
    const res = await connect();
    expect(res.statusCode).toBe(201);
    const { data } = res.json();
    expect(data.code).toMatch(/^\d{6}$/);
    expect(data.interactionsUrl).toMatch(
      new RegExp(`^${PUBLIC_BASE}/webhooks/discord/[A-Za-z0-9_-]{32,}$`),
    );
    const names = fake.commandRegistrations.at(-1)!.commands.map((c) => c.name);
    expect(names).toEqual(expect.arrayContaining(["link", "photo"]));
  });

  it("links the channel through the signed link command and emits channel.linked", async () => {
    const { code, path } = await connected();
    const res = await post(path, linkCommand(code));
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      type: 4,
      data: { content: "Your bot is connected.", flags: 64 },
    });
    expect(links.findByUser("u1", "discord")?.externalId).toBe(CHANNEL);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      name: "channel.linked",
      payload: { channel: "discord" },
      context: { userId: "u1", channel: "discord", externalId: CHANNEL },
    });
    const status = await app.inject({
      method: "GET",
      url: "/channels/discord",
      headers: { "x-user-id": "u1" },
    });
    expect(status.json().data).toMatchObject({ connected: true, linked: true });
  });

  it("answers a signed ping with a pong", async () => {
    const { path } = await connected();
    const res = await post(path, ping());
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ type: 1 });
  });

  it("refuses a bad, foreign or stale signature and a tampered body", async () => {
    const { code, path } = await connected();
    const body = linkCommand(code);

    const foreign = await post(path, body, { key: InteractionDiscordFake.strangerKey() });
    expect(foreign.statusCode).toBe(401);

    const signed = fake.signed(body);
    const tampered = await app.inject({
      method: "POST",
      url: path,
      headers: signed.headers,
      payload: signed.payload.replace(code, code === "000000" ? "000001" : "000000"),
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
    const { code, path } = await connected();
    const res = await post(path, linkCommand(code), { timestamp: "1000" });
    expect(res.statusCode).toBe(401);
    expect(links.findByUser("u1", "discord")).toBeUndefined();
  });

  it("answers a wrong, expired or replayed code with a message and does not link", async () => {
    const { code, path } = await connected();
    const wrong = code === "000000" ? "000001" : "000000";
    const bad = await post(path, linkCommand(wrong));
    expect(bad.statusCode).toBe(200);
    expect(bad.json().data.content).toBe("That code is not valid. Start the link again.");
    expect(links.findByUser("u1", "discord")).toBeUndefined();

    await clock.advanceTo("2026-12-15T01:00:00.000Z");
    await post(path, linkCommand(code));
    expect(links.findByUser("u1", "discord")).toBeUndefined();
    expect(events).toHaveLength(0);
  });

  it("does not link twice with the same code", async () => {
    const { code, path } = await connected();
    await post(path, linkCommand(code));
    await post(path, linkCommand(code, "777"));
    expect(links.findByUser("u1", "discord")?.externalId).toBe(CHANNEL);
    expect(events).toHaveLength(1);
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
    const { code, path } = await connected();
    await post(path, linkCommand(code));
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

  it("relinks to a new channel when a linked user sends a new code", async () => {
    const path = await linked();
    const { data } = (await connect()).json();
    const newPath = new URL(data.interactionsUrl).pathname;
    expect(newPath).not.toBe(path);
    await post(newPath, linkCommand(data.code, "888"));
    expect(links.findByUser("u1", "discord")?.externalId).toBe("888");
    expect(events.map((e) => e.name)).toEqual(["channel.linked", "channel.linked"]);
  });
});

describe("bot credential protection", () => {
  it("stores the token encrypted and never returns or logs it", async () => {
    const connectRes = await connect();
    const { data } = connectRes.json();
    const path = new URL(data.interactionsUrl).pathname;
    await post(path, linkCommand(data.code));
    const status = await app.inject({
      method: "GET",
      url: "/channels/discord",
      headers: { "x-user-id": "u1" },
    });

    for (const body of [connectRes.body, status.body]) {
      expect(body).not.toContain("SECRET-discord-bot-token");
    }
    expect(status.body).not.toContain(data.interactionsUrl);
    const persisted = JSON.stringify(store.dump());
    expect(persisted).not.toContain("SECRET-discord-bot-token");
    expect(persisted).not.toContain(path.split("/").at(-1)!);
    expect(logs.join("\n")).not.toContain("SECRET-discord-bot-token");
    expect(logs.join("\n")).not.toContain(data.code);
    expect(JSON.stringify(events)).not.toContain("SECRET-discord-bot-token");
  });

  it("sends with the decrypted token over plain HTTPS calls", async () => {
    const { code, path } = await connected();
    await post(path, linkCommand(code));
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
    const { code, path } = await connected();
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
    return { code, path, photos, handled, viaService, target };
  }

  const send = async (target: ReturnType<typeof createApp>, path: string, body: unknown) => {
    const { headers, payload } = fake.signed(body);
    return target.inject({ method: "POST", url: path, headers, payload });
  };

  it("matches a /photo interaction to the photo request made earlier", async () => {
    const { code, path, photos, viaService, target } = await wired();
    try {
      await send(target, path, linkCommand(code));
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
    const { code, path, photos, handled, target } = await wired();
    try {
      await send(target, path, linkCommand(code));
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
