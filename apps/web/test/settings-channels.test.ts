import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { SettingsChannelsView } from "../components/settings-channels-view";
import { chipOf, createChannelsStore, type ChannelsState } from "../lib/settings-channels";
import en from "../locales/en.json";
import vi from "../locales/vi.json";
import { fail, fakeGateway, ok, type Routes } from "./settings-fake";

const uuid = (n: string) => `00000000-0000-4000-8000-00000000000${n}`;
const account = (id: string, over: Record<string, unknown> = {}) => ({
  id: uuid(id),
  name: `Account ${id}`,
  code: `C${id}`,
  kind: "spending",
  bankBin: "970400",
  accountNumberMasked: "******1234",
  holderName: "A",
  mailSender: "bank@example.com",
  mailSubjectKeyword: "balance",
  emailNotificationsConfirmed: true,
  ...over,
});
const mailSetting = (id: string) => ({
  bankAccountId: uuid(id),
  bankBin: "970400",
  senderKey: "bank",
  bankAccountHint: "1234",
  expectMail: true,
  senderAddress: "bank@example.com",
  subjectKeyword: "balance",
  testState: "read",
});

const provider = (connected: boolean) => ({
  connected,
  lastSyncedAt: null,
  lastResult: null,
  accountLabel: null,
});

const forwarding = {
  address: "u-7f3m2@in.mywife.example",
  pendingConfirmationCode: null,
  confirmationExpiresAt: null,
};

const TG = "/api/notify/channels/telegram";
const DC = "/api/notify/channels/discord";
const routes = (over: Routes = {}): Routes => ({
  [`GET ${TG}`]: ok({ connected: true, linked: true, botUsername: "my_wife_demo_bot" }),
  [`GET ${DC}`]: ok({ connected: false, linked: false, applicationId: null }),
  "GET /api/ingest/forwarding/address": ok(forwarding),
  "GET /api/budget/accounts": ok({ accounts: ["1", "2", "3"].map((id) => account(id)) }),
  "GET /api/ingest/bank-mail-settings": ok({ settings: ["1", "2"].map(mailSetting) }),
  "GET /api/sync/calendar/status": ok({
    google: provider(true),
    apple: provider(false),
    nextAutoSyncAt: null,
  }),
  ...over,
});

async function setup(over: Routes = {}) {
  const gateway = fakeGateway(routes(over));
  let last: ChannelsState | undefined;
  const store = createChannelsStore((s) => (last = s), gateway.fetch);
  await store.load();
  return { gateway, store, state: () => last ?? store.state() };
}

const noop = () => undefined;
const render = (state: ChannelsState, locale: "en" | "vi" = "en") =>
  renderToStaticMarkup(
    h(SettingsChannelsView, {
      locale,
      state,
      actions: { onType: noop, onSend: noop, onRetry: noop },
    }),
  );
const block = (html: string, name: "Telegram" | "Discord") => {
  const start = html.indexOf(`>${name}</h3>`);
  const end = name === "Telegram" ? html.indexOf(">Discord</h3>") : html.indexOf("</section>");
  return html.slice(start, end);
};

describe("the three cards", () => {
  it("draws the chat blocks, the bank mail card and the calendars card from the routes", async () => {
    const html = render((await setup()).state());
    expect(html.match(/<section/g)).toHaveLength(3);
    const telegram = block(html, "Telegram");
    expect(telegram).toContain(en["settings.channels.linked"]);
    expect(telegram).toContain("TELEGRAM_BOT_TOKEN");
    expect(telegram).toContain("TELEGRAM_BOT_USERNAME");
    expect(telegram).toContain('value="@my_wife_demo_bot"');
    expect(telegram).toContain(`placeholder="${en["settings.channels.token_saved"]}"`);
    const discord = block(html, "Discord");
    expect(discord).toContain(en["settings.channels.unset"]);
    for (const label of ["DISCORD_BOT_TOKEN", "DISCORD_APPLICATION_ID", "DISCORD_PUBLIC_KEY"])
      expect(discord).toContain(label);
    expect(discord).toContain(
      `placeholder="${en["onboarding.connect.chat.discord.tokenPlaceholder"]}"`,
    );
    expect(discord).toContain(`placeholder="${en["settings.channels.public_key"]}"`);
    expect(html.match(/type="password"[^>]*value=""/g)).toHaveLength(2);
    expect(html.match(new RegExp(`>${en["settings.channels.test"]}<`, "g"))).toHaveLength(2);
    expect(html).toContain("u-7f3m2@in.mywife.example");
    expect(html).toContain("2 of 3 accounts have a test email read");
    expect(html).toContain('href="/budget/sheet?tab=accounts"');
    expect(html).toContain("Google Calendar connected · Apple Calendar not connected");
    expect(html).toContain('href="/schedule/calendar"');
  });

  it("is drawn in Vietnamese too", async () => {
    const html = render((await setup()).state(), "vi");
    expect(html).toContain("2 trên 3 tài khoản đã đọc được thư thử");
    expect(html).toContain(vi["settings.channels.linked"]);
  });

  it("does not count an account whose bank proof was taken back", async () => {
    const accounts = [account("1"), account("2", { emailNotificationsConfirmed: false })];
    const { state } = await setup({ "GET /api/budget/accounts": ok({ accounts }) });
    expect(render(state())).toContain("1 of 2 accounts");
  });

  it("lets every card and block fail alone, with a retry of its own", async () => {
    const { state, store, gateway } = await setup({
      [`GET ${DC}`]: fail("x", 404),
      "GET /api/ingest/forwarding/address": [
        fail("ingest.forwarding_unavailable", 503),
        ok(forwarding),
      ],
    });
    const html = render(state());
    expect(html.match(new RegExp(en["settings.contract.row_failed"], "g"))).toHaveLength(2);
    expect(block(html, "Telegram")).toContain(en["settings.channels.linked"]);
    expect(html).toContain("Google Calendar connected");
    const before = gateway.calls.length;
    await store.loadCard("mail");
    expect(gateway.calls.length).toBe(before + 3);
    expect(render(state())).toContain("2 of 3 accounts");
  });

  it("shows skeletons while loading", () => {
    const store = createChannelsStore(noop, fakeGateway({}).fetch);
    expect(render(store.state()).match(new RegExp(en["settings.loading"], "g"))?.length).toBe(4);
  });
});

describe("chip", () => {
  const base = {
    channel: "telegram" as const,
    connected: false,
    linked: false,
    stored: "",
    fields: { telegramToken: "", telegramUsername: "" },
    failed: false,
  };
  it.each([
    ["linked, nothing edited", { connected: true, linked: true }, "linked"],
    [
      "linked, edited",
      {
        connected: true,
        linked: true,
        fields: { telegramToken: "1:a", telegramUsername: "" },
      },
      "entered",
    ],
    ["connected only", { connected: true }, "entered"],
    ["all fields filled", { fields: { telegramToken: "1", telegramUsername: "b" } }, "entered"],
    ["nothing", {}, "unset"],
    ["one field", { fields: { telegramToken: "1", telegramUsername: "" } }, "unset"],
    ["after a failed test", { connected: true, linked: true, failed: true }, "entered"],
  ] as const)("%s", (_, over, expected) => {
    expect(chipOf({ ...base, ...over })).toBe(expected);
  });

  it("does not treat the stored username as an edit", () => {
    const fields = { telegramToken: "", telegramUsername: "my_bot" };
    expect(chipOf({ ...base, connected: true, linked: true, stored: "my_bot", fields })).toBe(
      "linked",
    );
  });
});

describe("send test message", () => {
  it("calls the test route for a linked bot with nothing edited", async () => {
    const { store, state, gateway } = await setup({
      [`POST ${TG}/test`]: ok({ delivered: true }),
    });
    await store.send("telegram");
    expect(gateway.calls.at(-1)).toEqual({ method: "POST", url: `${TG}/test`, body: undefined });
    expect(render(state())).not.toContain('role="alert"');
    expect(state().telegram.busy).toBe(false);
  });

  it("sends one message for two quick presses", async () => {
    const { store, gateway } = await setup({ [`POST ${TG}/test`]: ok({ delivered: true }) });
    await Promise.all([store.send("telegram"), store.send("telegram")]);
    expect(gateway.sent("POST")).toEqual([`${TG}/test`]);
  });

  it.each([
    ["not delivered", fail("notify.not_delivered", 502)],
    ["no network", "network" as const],
  ])("says so and marks the chip when %s", async (_, reply) => {
    const { store, state } = await setup({ [`POST ${TG}/test`]: reply });
    await store.send("telegram");
    const html = block(render(state()), "Telegram");
    expect(html).toContain('role="alert"');
    expect(html).toContain(en["settings.channels.not_delivered"]);
    expect(html).toContain(en["settings.channels.entered"]);
  });

  it("reads the status again when the bot is not linked any more", async () => {
    const { store, state, gateway } = await setup({
      [`GET ${TG}`]: [
        ok({ connected: true, linked: true, botUsername: "b" }),
        ok({ connected: true, linked: false, botUsername: "b" }),
      ],
      [`POST ${TG}/test`]: fail("notify.not_linked", 409),
    });
    await store.send("telegram");
    expect(gateway.sent("GET").filter((u) => u === TG)).toHaveLength(2);
    expect(state().telegram.linked).toBe(false);
  });

  it.each(["telegram", "discord"] as const)("asks for every field of %s first", async (channel) => {
    const { store, state, gateway } = await setup({
      [`GET ${TG}`]: ok({ connected: false, linked: false, botUsername: null }),
    });
    await store.send(channel);
    expect(gateway.sent("POST")).toEqual([]);
    expect(state()[channel].alertKey).toBe(`onboarding.connect.chat.${channel}.wait`);
  });

  // Q-0037 (2): replacing or adding a bot is not sent from Settings yet.
  it("never calls connect for new bot values", async () => {
    const { store, state, gateway } = await setup();
    store.type("telegram", "telegramToken", "1:new");
    await store.send("telegram");
    store.type("discord", "discordToken", "t");
    store.type("discord", "discordAppId", "a");
    store.type("discord", "discordPublicKey", "p");
    await store.send("discord");
    expect(gateway.sent("POST")).toEqual([]);
    expect(state().telegram.alertKey).toBe("settings.channels.replace_pending");
    expect(state().discord.alertKey).toBe("settings.channels.replace_pending");
    expect(block(render(state()), "Discord")).toContain(en["settings.channels.entered"]);
  });

  it("shows the same line for a connected bot that is not linked", async () => {
    const { store, state, gateway } = await setup({
      [`GET ${TG}`]: ok({ connected: true, linked: false, botUsername: "b" }),
    });
    await store.send("telegram");
    expect(gateway.sent("POST")).toEqual([]);
    expect(state().telegram.alertKey).toBe("settings.channels.replace_pending");
  });

  it("drops the line when a field is typed", async () => {
    const { store, state } = await setup();
    store.type("discord", "discordToken", "t");
    await store.send("discord");
    store.type("discord", "discordToken", "tt");
    expect(state().discord.alertKey).toBeNull();
  });
});
