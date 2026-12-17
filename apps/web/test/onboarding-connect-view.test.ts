import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import en from "../locales/en.json";
import vi from "../locales/vi.json";
import {
  SetupConnectionsView,
  type SetupConnectionsViewProps,
} from "../components/setup-connections-view";
import { initialConnect, rowsDone, type ConnectState } from "../lib/onboarding-connect";

const catalogs = { vi, en } as unknown as Record<"vi" | "en", Record<string, string>>;
const escaped = (text: string) => renderToStaticMarkup(createElement("i", null, text)).slice(3, -4);
const noop = () => {};
const none = { connected: false, linked: false };

const initial = initialConnect({
  telegram: none,
  discord: none,
  calendar: { google: false, apple: false },
  items: [],
  savedZone: "Asia/Ho_Chi_Minh",
  browserZone: "Asia/Ho_Chi_Minh",
});
const state = (over: Partial<ConnectState> = {}): ConnectState => ({ ...initial, ...over });
const base: SetupConnectionsViewProps = {
  locale: "vi",
  state: initial,
  done: rowsDone([], { google: false, apple: false }),
  videoRef: { current: null },
  onChannel: noop,
  onZoneChoice: noop,
  onCalendarKind: noop,
  onField: noop,
  onRun: noop,
  onConfirm: noop,
  onCopy: noop,
};
const view = (props: Partial<SetupConnectionsViewProps> = {}) =>
  renderToStaticMarkup(createElement(SetupConnectionsView, { ...base, ...props }));

function inOrder(html: string, texts: string[]) {
  let from = 0;
  for (const text of texts) {
    const at = html.indexOf(text, from);
    expect(at, `"${text}" after position ${from}`).toBeGreaterThanOrEqual(0);
    from = at + text.length;
  }
}

/** Every key the step can show (lead-fe table of MW-268). */
const KEYS = [
  "title progress checked copy",
  "chat.title chat.note chat.action chat.options chat.where chat.telegram.where",
  "chat.telegram.open chat.discord.where chat.discord.open chat.telegram.tokenLabel",
  "chat.telegram.usernameLabel chat.discord.tokenLabel chat.discord.appIdLabel",
  "chat.discord.publicKeyLabel chat.telegram.tokenPlaceholder chat.telegram.usernamePlaceholder",
  "chat.discord.tokenPlaceholder chat.discord.appIdPlaceholder chat.discord.publicKeyPlaceholder",
  "chat.telegram.help chat.discord.help chat.telegram.wait chat.discord.wait",
  "chat.telegram.stage2 chat.discord.stage2 chat.discord.url chat.code chat.codePlaceholder",
  "chat.confirm chat.result chat.dnd",
  "key.title key.note key.action key.label key.placeholder key.help key.wait key.result",
  "key.provider.anthropic key.provider.openai key.provider.google key.provider.openrouter",
  "key.provider.other",
  "tz.title tz.note tz.action tz.options tz.vn tz.other tz.name tz.placeholder tz.help",
  "tz.wait tz.result",
  "cal.title cal.note cal.action cal.options cal.google cal.apple cal.appleId",
  "cal.appleIdPlaceholder cal.password cal.passwordPlaceholder cal.googleHelp cal.appleHelp",
  "cal.wait cal.result",
  "perm.title perm.note perm.action perm.preview",
]
  .join(" ")
  .split(" ");

describe.each(["vi", "en"] as const)("setup step 3 (%s)", (locale) => {
  const t = (key: string) => escaped(catalogs[locale][`onboarding.connect.${key}`]!);
  const render = (props: Partial<SetupConnectionsViewProps> = {}) => view({ locale, ...props });

  it("has every text in the catalog", () => {
    expect(KEYS.filter((key) => !catalogs[locale][`onboarding.connect.${key}`])).toEqual([]);
  });

  it("shows the title, the count and the five rows in order", () => {
    const html = render();
    inOrder(html, [
      "<h2",
      t("title"),
      t("progress")
        .replace("{done}", "0")
        .replace("{total}", "5")
        .replace("{reqDone}", "0")
        .replace("{reqTotal}", "4"),
      t("chat.title"),
      t("chat.telegram.help"),
      t("chat.dnd"),
      t("chat.where"),
      t("chat.telegram.where"),
      'href="https://t.me/BotFather"',
      `aria-label="${t("chat.options")}"`,
      "TELEGRAM_BOT_TOKEN",
      "TELEGRAM_BOT_USERNAME",
      t("chat.action"),
      t("chat.telegram.wait"),
      t("key.title"),
      t("key.help"),
      t("key.label"),
      t("key.wait"),
      t("tz.title"),
      `aria-label="${t("tz.options")}"`,
      t("tz.action"),
      t("cal.title"),
      escaped(catalogs[locale]["onboarding.tag.optional"]!),
      t("cal.googleHelp"),
      `aria-label="${t("cal.options")}"`,
      t("perm.title"),
      t("perm.note"),
      t("perm.action"),
    ]);
  });

  it("opens fixed links in a new tab without the opener", () => {
    expect(render()).toContain('target="_blank" rel="noopener noreferrer"');
  });

  it("keeps the action dashed and disabled while fields are empty", () => {
    expect(render()).toMatch(/<button[^>]*class="setup-connect-waiting"[^>]*aria-disabled="true"/);
  });

  it("asks for the code in a status box, with the Discord address and Copy", () => {
    const interactionsUrl = "https://app.example.test/hook";
    const html = render({
      state: state({ channel: "discord", stage2: { channel: "discord", interactionsUrl } }),
    });
    inOrder(html, [
      "DISCORD_PUBLIC_KEY",
      'role="status"',
      t("chat.discord.stage2"),
      t("chat.discord.url"),
      interactionsUrl,
      t("copy"),
      t("chat.code"),
      'inputMode="numeric"',
      t("chat.confirm"),
    ]);
    expect(html).not.toContain(`>${t("chat.action")}<`);
  });

  it("shows the result pills and the done rows, and Checked for a saved key", () => {
    const html = render({
      state: state({
        linked: { telegram: true, discord: false },
        confirmedZone: "Asia/Ho_Chi_Minh",
        calendar: { google: true, apple: false },
      }),
      done: { chat: true, key: true, timeZone: true, calendar: true, permission: true },
    });
    for (const key of ["chat.result", "tz.result", "cal.result", "checked"]) {
      expect(html).toContain(t(key));
    }
    expect(html).not.toContain(t("key.result").split("{")[0]);
    expect(html.match(/data-done="true"/g)).toHaveLength(5);
  });

  it("names the provider and the model count after a test call", () => {
    const html = render({ state: state({ keyResult: { provider: "anthropic", count: 4 } }) });
    expect(html).toContain(
      t("key.result").replace("{provider}", "Anthropic").replace("{count}", "4"),
    );
  });

  it("shows one alert inside the row that refused", () => {
    const html = render({
      state: state({ alerts: { key: "onboarding.connect.error.ai.key_refused" } }),
    });
    expect(html.match(/role="alert"/g)).toHaveLength(1);
    inOrder(html, [t("key.title"), 'role="alert"', t("error.ai.key_refused"), t("tz.title")]);
  });

  it("marks the running button busy", () => {
    const html = render({ state: state({ pending: { permission: true } }) });
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*aria-busy="true"[^>]*>[^<]*<\/button>/);
  });

  it("asks Apple for the two fields", () => {
    const html = render({ state: state({ calendarKind: "apple" }) });
    inOrder(html, [t("cal.appleHelp"), t("cal.appleId"), t("cal.password"), t("cal.wait")]);
  });
});
