import { describe, expect, it, vi as vitest } from "vitest";
import { GET } from "../app/sw.js/route";
import { decodePublicKey } from "../lib/push-subscription";
import {
  botLinked,
  botSent,
  CHANNEL_FIELDS,
  fieldTyped,
  checkCamera,
  codeDigits,
  confirmBotCode,
  connectApple,
  connectBot,
  connectErrorKey,
  enablePush,
  grantCameraConsent,
  initialConnect,
  loadConnections,
  progressCounts,
  readCalendarReturn,
  rowAction,
  rowsDone,
  saveKey,
  saveTimeZone,
  startGoogle,
  timeZonePreselection,
  type ConnectState,
} from "../lib/onboarding-connect";
import { missingCount, doneSteps, type SetupProgress } from "../lib/onboarding";

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const ok = (data: unknown, status = 200) => json(status, { ok: true, data });
const refused = (status: number, code: string) =>
  json(status, { ok: false, error: { code, message: code } });
const calls = (...responses: Response[]) => {
  const doFetch = vitest.fn(async (_url: string, _init?: RequestInit) => responses.shift()!);
  const sent = () =>
    doFetch.mock.calls.map(([url, init]) => [
      init?.method ?? "GET",
      url,
      init?.body ? (JSON.parse(init.body as string) as unknown) : undefined,
    ]);
  return { doFetch, sent };
};

type Item = SetupProgress["items"][number];
const item = (step: Item["step"], status: Item["status"]): Item => ({
  step,
  status,
  checked: false,
  required: step !== "do_not_disturb",
});
const noCalendar = { google: false, apple: false };
const REQUIRED = [
  "connect_channel",
  "llm_key",
  "time_zone",
  "notifications_camera_install",
] as const;

describe("step 3 in the wizard", () => {
  it("marks step 3 done only with every item, the optional one done or skipped", () => {
    const done = REQUIRED.map((s) => item(s, "done"));
    expect(doneSteps([...done, item("do_not_disturb", "pending")]).has(3)).toBe(false);
    expect(doneSteps([...done, item("do_not_disturb", "done")]).has(3)).toBe(true);
    expect(doneSteps([...done.slice(1), item("do_not_disturb", "done")]).has(3)).toBe(false);
  });

  it.each([
    [[...REQUIRED, "do_not_disturb", "mail_forwarding"], 4],
    [["time_zone"], 1],
    [["do_not_disturb", "sign_contract"], 0],
    [[], 0],
  ] as const)("counts the required items left of %j", (missing, count) => {
    expect(missingCount(3, [...missing])).toBe(count);
  });
});

describe("rows", () => {
  it.each([
    [[], noCalendar, { done: 0, total: 5, reqDone: 0, reqTotal: 4 }],
    [["connect_channel", "llm_key"], noCalendar, { done: 2, total: 5, reqDone: 2, reqTotal: 4 }],
    [[], { google: false, apple: true }, { done: 1, total: 5, reqDone: 0, reqTotal: 4 }],
    [[...REQUIRED], { google: true, apple: false }, { done: 5, total: 5, reqDone: 4, reqTotal: 4 }],
  ] as const)("counts %j with calendar %j", (steps, calendar, counts) => {
    const done = rowsDone(
      steps.map((s) => item(s, "done")),
      calendar,
    );
    expect(progressCounts(done)).toEqual(counts);
  });

  it("does not count a pending item", () => {
    expect(rowsDone([item("llm_key", "pending")], noCalendar).key).toBe(false);
  });

  const state = (
    over: Partial<ConnectState> = {},
    fields: Partial<ConnectState["fields"]> = {},
  ) => {
    const base = initialConnect({
      telegram: { connected: false, linked: false },
      discord: { connected: false, linked: false },
      calendar: noCalendar,
      items: [],
      savedZone: "Asia/Ho_Chi_Minh",
      browserZone: "Asia/Ho_Chi_Minh",
    });
    return { ...base, ...over, fields: { ...base.fields, ...fields } };
  };
  const none = rowsDone([], noCalendar);
  const all = rowsDone(
    REQUIRED.map((s) => item(s, "done")),
    { google: true, apple: true },
  );
  const stage2 = { channel: "telegram", interactionsUrl: null } as const;

  it.each([
    ["chat waits", "chat", state(), none, "wait"],
    ["chat waits on one field", "chat", state({}, { telegramToken: "t" }), none, "wait"],
    [
      "chat is ready",
      "chat",
      state({}, { telegramToken: "t", telegramUsername: "u" }),
      none,
      "ready",
    ],
    [
      "discord needs three fields",
      "chat",
      state({ channel: "discord" }, { discordToken: "t", discordAppId: "a" }),
      none,
      "wait",
    ],
    ["chat asks for the code", "chat", state({ stage2 }), none, "stage2"],
    [
      "linked chat shows the result",
      "chat",
      state({ linked: { telegram: true, discord: false } }),
      all,
      "result",
    ],
    ["key waits", "key", state(), none, "wait"],
    ["key is ready", "key", state({}, { apiKey: "k" }), none, "ready"],
    [
      "tested key shows the result",
      "key",
      state({ keyResult: { provider: "openai", count: 2 } }),
      all,
      "result",
    ],
    ["done key after a reload", "key", state(), all, "checked"],
    ["time zone is ready at once", "timeZone", state(), none, "ready"],
    ["other zone waits for a name", "timeZone", state({ zoneChoice: "other" }), none, "wait"],
    [
      "confirmed zone shows the result",
      "timeZone",
      state({ confirmedZone: "Asia/Ho_Chi_Minh" }),
      all,
      "result",
    ],
    [
      "another zone can be confirmed again",
      "timeZone",
      state({ confirmedZone: "Asia/Ho_Chi_Minh", zoneChoice: "other" }, { zoneName: "Asia/Tokyo" }),
      all,
      "ready",
    ],
    ["google is ready at once", "calendar", state(), none, "ready"],
    [
      "apple waits",
      "calendar",
      state({ calendarKind: "apple" }, { appleId: "a@b.c" }),
      none,
      "wait",
    ],
    [
      "apple is ready",
      "calendar",
      state({ calendarKind: "apple" }, { appleId: "a@b.c", applePassword: "p" }),
      none,
      "ready",
    ],
    [
      "connected calendar shows the result",
      "calendar",
      state({ calendar: { google: true, apple: false } }),
      all,
      "result",
    ],
  ] as const)("%s", (_name, id, given, done, action) => {
    expect(rowAction(id, given, done)).toBe(action);
  });

  it.each([
    [{ connected: false, linked: false }, { connected: false, linked: false }, "telegram", false],
    [{ connected: true, linked: false }, { connected: false, linked: false }, "telegram", true],
    [{ connected: false, linked: false }, { connected: true, linked: false }, "discord", false],
    [{ connected: true, linked: false }, { connected: true, linked: true }, "discord", false],
  ] as const)("preselects the channel from %j and %j", (telegram, discord, channel, opens) => {
    const found = initialConnect({
      telegram,
      discord,
      calendar: noCalendar,
      items: [],
      savedZone: "Asia/Ho_Chi_Minh",
      browserZone: "Asia/Ho_Chi_Minh",
    });
    expect(found.channel).toBe(channel);
    expect(found.stage2 !== null).toBe(opens);
  });

  it("preselects Apple when only Apple is connected", () => {
    const found = initialConnect({
      telegram: { connected: false, linked: false },
      discord: { connected: false, linked: false },
      calendar: { google: false, apple: true },
      items: [],
      savedZone: "Asia/Ho_Chi_Minh",
      browserZone: "Asia/Ho_Chi_Minh",
    });
    expect(found.calendarKind).toBe("apple");
  });
});

describe("time zone preselection", () => {
  const HCM = "Asia/Ho_Chi_Minh";
  it.each([
    ["the default", HCM, HCM, false, "vn", ""],
    ["the old name of the same zone", "Asia/Saigon", HCM, false, "vn", ""],
    ["another browser zone", "Europe/Paris", HCM, false, "other", "Europe/Paris"],
    ["a saved zone", HCM, "Asia/Tokyo", false, "other", "Asia/Tokyo"],
    ["a saved zone over the browser", "Europe/Paris", "Asia/Tokyo", false, "other", "Asia/Tokyo"],
    ["a confirmed default over the browser", "Europe/Paris", HCM, true, "vn", ""],
  ] as const)("follows %s", (_name, browser, saved, confirmed, choice, name) => {
    expect(timeZonePreselection(browser, saved, confirmed)).toEqual({ choice, name });
  });
});

describe("six-digit code", () => {
  it.each([
    ["123456", "123456"],
    ["12 34-56", "123456"],
    ["abc1", "1"],
    ["1234567", "123456"],
  ])("keeps the digits of %s", (raw, code) => {
    expect(codeDigits(raw)).toBe(code);
  });
});

describe("alert keys", () => {
  it.each([
    "notify.invalid_bot",
    "notify.invalid_code",
    "notify.code_expired",
    "notify.too_many_attempts",
    "notify.event_unavailable",
    "ai.invalid_request",
    "ai.provider_unknown",
    "ai.key_refused",
    "ai.secrets_unavailable",
    "ai.key_save_failed",
    "identity.invalid_setting",
    "identity.consent_text_outdated",
    "camera.blocked",
    "camera.missing",
    "push.unavailable",
    "calendar.access_denied",
    "calendar.invalid_state",
    "calendar.consent_required",
    "calendar.link_failed",
    "calendar.test_event_failed",
    "calendar.invalid_credentials",
    "calendar.apple_unavailable",
  ])("has a text for %s", (code) => {
    expect(connectErrorKey(code)).toBe(`onboarding.connect.error.${code}`);
  });

  it.each(["", "identity.event_unavailable", "gateway.timeout"])("falls back for %j", (code) => {
    expect(connectErrorKey(code)).toBe("onboarding.error.save");
  });
});

describe("Google return", () => {
  it.each([
    ["?step=3&calendar=google&result=connected", { errorKey: null }],
    [
      "?step=3&calendar=google&result=failed&reason=access_denied",
      { errorKey: "onboarding.connect.error.calendar.access_denied" },
    ],
    [
      "?step=3&calendar=google&result=failed",
      { errorKey: "onboarding.connect.error.calendar.link_failed" },
    ],
    ["?step=3&calendar=google&result=maybe", null],
    ["?step=2", null],
    ["", null],
  ])("reads %j", (search, found) => {
    expect(readCalendarReturn(search)).toEqual(found);
  });
});

describe("requests", () => {
  const status = (connected: boolean) => ({ connected, linked: false });
  const provider = (connected: boolean) => ({
    connected,
    lastSyncedAt: null,
    lastResult: null,
    accountLabel: null,
  });

  it("reads both channels, the calendar status and the saved zone", async () => {
    const doFetch = async (url: string) => {
      if (url.endsWith("telegram")) return ok({ ...status(true), botUsername: "b" });
      if (url.endsWith("discord")) return ok({ ...status(false), applicationId: null });
      if (url.endsWith("settings")) return ok({ values: { "calendar.time_zone": "Asia/Tokyo" } });
      return ok({ google: provider(false), apple: provider(true), nextAutoSyncAt: null });
    };
    expect(await loadConnections(doFetch)).toEqual({
      savedZone: "Asia/Tokyo",
      telegram: status(true),
      discord: status(false),
      calendar: { google: false, apple: true },
    });
  });

  it("is null when one read fails", async () => {
    expect(await loadConnections(async () => json(500, {}))).toBeNull();
  });

  it.each([
    ["Asia/Ho_Chi_Minh", "Asia/Tokyo", "other", "Asia/Tokyo"],
    ["Asia/Tokyo", "Asia/Ho_Chi_Minh", "vn", ""],
  ])(
    "shows the server's zone when step 3 is entered again, from %s to %s",
    async (before, after, choice, name) => {
      let zone = before;
      const server = async (url: string, init?: RequestInit) => {
        if (init?.method === "PUT") {
          zone = (JSON.parse(init.body as string) as { value: string }).value;
          return ok({
            key: "calendar.time_zone",
            direction: "tightening",
            effectiveFrom: "2026-12-17T00:00:00Z",
          });
        }
        if (url.endsWith("settings")) return ok({ values: { "calendar.time_zone": zone } });
        if (url.endsWith("telegram")) return ok({ ...status(false), botUsername: null });
        if (url.endsWith("discord")) return ok({ ...status(false), applicationId: null });
        return ok({ google: provider(false), apple: provider(false), nextAutoSyncAt: null });
      };
      const enter = async () =>
        initialConnect({
          ...(await loadConnections(server))!,
          items: [item("time_zone", "done")],
          browserZone: "Asia/Ho_Chi_Minh",
        });
      await enter();
      await saveTimeZone(after, server);
      const again = await enter();
      expect(again.confirmedZone).toBe(after);
      expect(again.zoneChoice).toBe(choice);
      expect(again.fields.zoneName).toBe(name);
    },
  );

  it.each([
    ["telegram", "telegramToken", null],
    ["discord", "discordToken", "https://app.example.test/hook"],
  ] as const)("keeps the %s token once the bot is accepted", (channel, token, url) => {
    const before = initialConnect({
      telegram: status(false),
      discord: status(false),
      calendar: noCalendar,
      items: [],
      savedZone: "Asia/Ho_Chi_Minh",
      browserZone: "Asia/Ho_Chi_Minh",
    });
    const fields = { ...before.fields, [token]: "secret", code: "1" };
    const after = botSent({ ...before, channel, fields }, channel, url);
    expect(after.fields[token]).toBe("secret");
    expect(after.fields.code).toBe("");
    expect(after.linked[channel]).toBe(false);
    expect(after.stage2).toEqual({ channel, interactionsUrl: url });
    expect(rowAction("chat", after, rowsDone([], noCalendar))).toBe("stage2");
  });

  it.each(["telegram", "discord"] as const)(
    "shows the result beside the kept %s values until they are edited",
    (channel) => {
      const before = initialConnect({
        telegram: status(false),
        discord: status(false),
        calendar: noCalendar,
        items: [],
        savedZone: "Asia/Ho_Chi_Minh",
        browserZone: "Asia/Ho_Chi_Minh",
      });
      const keys = CHANNEL_FIELDS[channel];
      const fields = { ...before.fields };
      for (const key of keys) fields[key] = "value";
      const sent = botSent({ ...before, channel, fields }, channel, null);
      const linked = botLinked({ ...sent, fields: { ...sent.fields, code: "123456" } }, channel);
      const none = rowsDone([], noCalendar);
      for (const key of keys) expect(linked.fields[key]).toBe("value");
      expect(linked.fields.code).toBe("");
      expect(rowAction("chat", linked, none)).toBe("result");
      const edited = fieldTyped(linked, keys[0]!, "other");
      expect(edited.fields[keys[0]!]).toBe("other");
      expect(rowAction("chat", edited, none)).toBe("ready");
    },
  );

  it("sends the Telegram and Discord credentials and returns the Discord address", async () => {
    const t = calls(ok({ botUsername: "b" }, 201));
    const fields = initialFields({ telegramToken: " t ", telegramUsername: "u" });
    expect(await connectBot("telegram", fields, t.doFetch)).toEqual({
      ok: true,
      interactionsUrl: null,
    });
    expect(t.sent()).toEqual([
      ["POST", "/api/notify/channels/telegram", { botToken: "t", botUsername: "u" }],
    ]);

    const url = "https://app.example.test/hook";
    const d = calls(ok({ applicationId: "a", interactionsUrl: url }, 201));
    const discord = initialFields({ discordToken: "t", discordAppId: "a", discordPublicKey: "k" });
    expect(await connectBot("discord", discord, d.doFetch)).toEqual({
      ok: true,
      interactionsUrl: url,
    });
    expect(d.sent()).toEqual([
      [
        "POST",
        "/api/notify/channels/discord",
        { botToken: "t", applicationId: "a", publicKey: "k" },
      ],
    ]);
  });

  it("confirms the code and names a refusal", async () => {
    const c = calls(ok({ linked: true }), refused(400, "notify.invalid_code"));
    expect(await confirmBotCode("discord", "123456", c.doFetch)).toEqual({ ok: true });
    expect(await confirmBotCode("discord", "000000", c.doFetch)).toEqual({
      ok: false,
      errorKey: "onboarding.connect.error.notify.invalid_code",
    });
    expect(c.sent()[0]).toEqual([
      "POST",
      "/api/notify/channels/discord/confirm",
      { code: "123456" },
    ]);
  });

  const view = { provider: "anthropic", model: "m1", keyId: "k", role: "primary" };

  it("tests a key and reads the provider and the model count", async () => {
    const c = calls(ok({ key: { ...view, valid: true }, models: ["a", "b"] }));
    expect(await saveKey("sk", c.doFetch)).toEqual({
      ok: true,
      result: { provider: "anthropic", count: 2 },
    });
    expect(c.sent()).toEqual([["POST", "/api/keys", { apiKey: "sk" }]]);
  });

  it.each([
    [ok({ key: { ...view, valid: false }, models: [] }), "ai.key_refused"],
    [refused(422, "ai.provider_unknown"), "ai.provider_unknown"],
    [json(413, {}), "ai.invalid_request"],
    [json(415, {}), "ai.invalid_request"],
  ])("names a refused key %#", async (response, code) => {
    expect(await saveKey("sk", async () => response)).toEqual({
      ok: false,
      errorKey: `onboarding.connect.error.${code}`,
    });
  });

  it("saves the time zone", async () => {
    const c = calls(
      ok({
        key: "calendar.time_zone",
        direction: "tightening",
        effectiveFrom: "2026-12-17T00:00:00Z",
      }),
    );
    expect(await saveTimeZone("Asia/Tokyo", c.doFetch)).toEqual({ ok: true });
    expect(c.sent()).toEqual([
      ["PUT", "/api/settings", { key: "calendar.time_zone", value: "Asia/Tokyo" }],
    ]);
  });

  const consent = (kind: string) =>
    ok({ consent: { kind, textVersion: 1, grantedAt: "2026-12-17T00:00:00Z", revokedAt: null } });

  it("asks consent and then sends the browser to Google", async () => {
    const c = calls(consent("google_sync"), ok({ authorizationUrl: "https://g.example/a" }));
    expect(await startGoogle(c.doFetch)).toEqual({ ok: true, url: "https://g.example/a" });
    expect(c.sent()).toEqual([
      ["POST", "/api/consents", { kind: "google_sync", textVersion: 1 }],
      ["POST", "/api/sync/link/start", { target: "calendar" }],
    ]);
  });

  it("asks consent and then connects Apple, naming a bare refusal code", async () => {
    const c = calls(consent("apple_calendar_sync"), refused(422, "invalid_credentials"));
    expect(await connectApple("a@b.c", "pw", c.doFetch)).toEqual({
      ok: false,
      errorKey: "onboarding.connect.error.calendar.invalid_credentials",
    });
    expect(c.sent()).toEqual([
      ["POST", "/api/consents", { kind: "apple_calendar_sync", textVersion: 1 }],
      ["POST", "/api/sync/link/apple", { appleId: "a@b.c", appPassword: "pw" }],
    ]);
  });

  it("records the camera consent and names an outdated text", async () => {
    const c = calls(consent("camera"), refused(409, "identity.consent_text_outdated"));
    expect(await grantCameraConsent(c.doFetch)).toEqual({ ok: true });
    expect(await grantCameraConsent(c.doFetch)).toEqual({
      ok: false,
      errorKey: "onboarding.connect.error.identity.consent_text_outdated",
    });
  });
});

describe("camera check", () => {
  const stream = {} as MediaStream;
  const deps = () => {
    const analyze = vitest.fn(() => []);
    return {
      getUserMedia: vitest.fn(async () => stream),
      showPreview: vitest.fn(async () => "frame"),
      analyzer: { analyze },
      now: () => 5,
      analyze,
    };
  };

  it("analyses one preview frame", async () => {
    const d = deps();
    expect(await checkCamera(d)).toEqual({ ok: true });
    expect(d.getUserMedia).toHaveBeenCalledWith({ video: true });
    expect(d.analyze).toHaveBeenCalledExactlyOnceWith("frame", 5);
  });

  it.each([
    ["NotFoundError", "onboarding.connect.error.camera.missing"],
    ["NotAllowedError", "onboarding.connect.error.camera.blocked"],
    ["NotReadableError", "onboarding.error.save"],
  ])("names %s", async (name, errorKey) => {
    const d = deps();
    d.getUserMedia.mockRejectedValue(Object.assign(new Error(), { name }));
    expect(await checkCamera(d)).toEqual({ ok: false, errorKey });
    expect(d.analyze).not.toHaveBeenCalled();
  });
});

describe("notifications", () => {
  const subscription = { endpoint: "https://push.example/x", keys: { p256dh: "p", auth: "a" } };
  const deps = (permission: NotificationPermission) => ({
    requestPermission: vitest.fn(async () => permission),
    subscribe: vitest.fn(async () => subscription),
  });
  const unavailable = { ok: false, errorKey: "onboarding.connect.error.push.unavailable" };

  it("subscribes with the public key and saves the subscription", async () => {
    const c = calls(ok({ publicKey: "BAb" }), ok({ id: "p1" }, 201));
    const d = deps("granted");
    expect(await enablePush(d, c.doFetch)).toEqual({ ok: true });
    expect(d.subscribe).toHaveBeenCalledWith("BAb");
    expect(c.sent()).toEqual([
      ["GET", "/api/push/public-key", undefined],
      ["POST", "/api/push/subscriptions", subscription],
    ]);
  });

  it("stops on a denied permission", async () => {
    const c = calls();
    expect(await enablePush(deps("denied"), c.doFetch)).toEqual(unavailable);
    expect(c.sent()).toEqual([]);
  });

  it("reports a server without push keys and a failed subscribe", async () => {
    const c = calls(refused(503, "notify.push_unavailable"), ok({ publicKey: "BAb" }));
    expect(await enablePush(deps("granted"), c.doFetch)).toEqual(unavailable);
    const d = deps("granted");
    d.subscribe.mockRejectedValue(new Error("no push service"));
    expect(await enablePush(d, c.doFetch)).toEqual(unavailable);
  });
});

function initialFields(over: Partial<ConnectState["fields"]>): ConnectState["fields"] {
  const none = { connected: false, linked: false };
  const base = initialConnect({
    telegram: none,
    discord: none,
    calendar: noCalendar,
    items: [],
    savedZone: "Asia/Ho_Chi_Minh",
    browserZone: "Asia/Ho_Chi_Minh",
  });
  return { ...base.fields, ...over };
}

describe("web push key", () => {
  it("decodes a base64url key without padding", () => {
    expect([...decodePublicKey("-_8")]).toEqual([251, 255]);
  });

  it("serves a service worker that carries no text for the user", async () => {
    const res = GET();
    expect(res.headers.get("content-type")).toContain("text/javascript");
    const worker = await res.text();
    expect(worker).toContain("skipWaiting");
    expect(worker).not.toContain("showNotification");
  });
});
