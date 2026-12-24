/** The send time of a chat photo is the channel's message time, not the time we read it (#1471). */
import { describe, expect, it } from "vitest";
import { createDiscordChannel } from "../src/channels/discord";
import { createTelegramChannel } from "../src/channels/telegram";

const NOW = "2026-11-02T06:30:00.000Z";
const clock = { now: () => new Date(NOW) };
const channelOptions = { baseUrl: "http://127.0.0.1:1", token: "t", clock };

const at = (iso: string) => Date.parse(iso);

const telegram = createTelegramChannel(channelOptions);
const telegramPhoto = (date: unknown) =>
  telegram.parseReply({
    update_id: 1,
    message: { message_id: 1, date, chat: { id: 7 }, photo: [{ file_id: "f" }] },
  });

/** A Discord snowflake made at an instant: milliseconds since 2015 above 22 other bits. */
const snowflake = (ms: number) => String((BigInt(ms - at("2015-01-01T00:00:00.000Z")) << 22n) + 5n);

const discord = createDiscordChannel(channelOptions);
const discordPhoto = (id: unknown) =>
  discord.parseReply({
    id,
    type: 2,
    channel_id: "555",
    member: { user: { id: "u" } },
    data: {
      name: "photo",
      options: [{ name: "file", type: 11, value: "a1" }],
      resolved: { attachments: { a1: { url: "https://cdn.discordapp.com/a.jpg" } } },
    },
  });

/** [case, channel time in ms or a broken value, expected send time] */
const rows: Array<[string, number | undefined, string]> = [
  ["a delayed delivery", at("2026-11-02T06:01:00.000Z"), "2026-11-02T06:01:00.000Z"],
  ["a day old redelivery", at("2026-11-01T06:30:00.000Z"), "2026-11-01T06:30:00.000Z"],
  ["a time ahead of our clock", at("2026-11-02T06:45:00.000Z"), NOW],
  ["a time older than any redelivery", at("2026-10-30T06:00:00.000Z"), NOW],
  ["no time", undefined, NOW],
];

describe("the send time of a chat photo", () => {
  it.each(rows)("telegram: %s", async (_name, ms, expected) => {
    const reply = await telegramPhoto(ms === undefined ? undefined : ms / 1000);
    expect(reply).toMatchObject({ kind: "photo", sentAt: expected });
  });

  it.each(rows)("discord: %s", async (_name, ms, expected) => {
    const reply = await discordPhoto(ms === undefined ? undefined : snowflake(ms));
    expect(reply).toMatchObject({ kind: "photo", sentAt: expected });
  });

  it.each([["0"], [0], [-5], ["1762063200"], [Number.NaN], [1e20]])(
    "telegram: a broken date %j falls back to our clock",
    async (date) => {
      expect(await telegramPhoto(date)).toMatchObject({ sentAt: NOW });
    },
  );

  it.each([["abc"], [""], ["-1"], ["1.5"], ["1100"], [null], ["9".repeat(40)]])(
    "discord: a broken interaction id %j falls back to our clock",
    async (id) => {
      expect(await discordPhoto(id)).toMatchObject({ sentAt: NOW });
    },
  );

  it("telegram: a button tap has no time of its own, so the date of the bot message is not used", async () => {
    const reply = await telegram.parseReply({
      callback_query: {
        from: { id: 7 },
        data: "q1:up",
        message: { date: at("2026-11-02T06:00:00.000Z") / 1000 },
      },
    });
    expect(reply).toMatchObject({ kind: "button", sentAt: NOW });
  });
});
