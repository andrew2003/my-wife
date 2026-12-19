import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi as vitest } from "vitest";
import { SettingsTimeView, type TimeViewProps } from "../components/settings-time-view";
import {
  createTimeStore,
  offsetLabel,
  parseTimeValues,
  persistTimeChange,
  readPushState,
  turnPushOff,
  turnPushOn,
  zoneOptions,
  type PushBrowser,
  type TimeChange,
} from "../lib/settings-time";
import en from "../locales/en.json";
import vi from "../locales/vi.json";

const AT = new Date("2026-11-28T02:35:00Z");
const ok = (data: unknown) =>
  new Response(JSON.stringify({ ok: true, data }), {
    headers: { "content-type": "application/json" },
  });

describe("time values", () => {
  it("takes the registry defaults for missing or invalid values", () => {
    expect(parseTimeValues({ "notify.evening_digest_time": "soon" })).toEqual({
      zone: "Asia/Ho_Chi_Minh",
      quiet: { from: "23:00", to: "06:30" },
      morning: "07:00",
      evening: "21:30",
      digest: true,
    });
  });
  it("reads the saved values", () => {
    expect(
      parseTimeValues({
        "calendar.time_zone": "Asia/Tokyo",
        "notify.quiet_hours": { from: "22:00", to: "05:00" },
        "notify.morning_digest_time": "06:45",
        "notify.evening_digest_time": "21:00",
        "notify.todo_digest_enabled": false,
      }),
    ).toEqual({
      zone: "Asia/Tokyo",
      quiet: { from: "22:00", to: "05:00" },
      morning: "06:45",
      evening: "21:00",
      digest: false,
    });
  });
});

describe("zone options", () => {
  it("lists the ten zones in canvas order with the offsets of the given date", () => {
    const labels = zoneOptions("Asia/Ho_Chi_Minh", AT, "en").map((z) => z.label);
    expect(labels).toEqual([
      "Vietnam (Ho Chi Minh City) · UTC+7",
      "Thailand (Bangkok) · UTC+7",
      "Singapore · UTC+8",
      "Japan (Tokyo) · UTC+9",
      "South Korea (Seoul) · UTC+9",
      "Australia (Sydney) · UTC+11",
      "United Kingdom (London) · UTC+0",
      "Germany (Berlin) · UTC+1",
      "USA (New York) · UTC−5",
      "USA (Los Angeles) · UTC−8",
    ]);
    expect(zoneOptions("Asia/Ho_Chi_Minh", AT, "vi")[6]?.label).toBe("Anh (London) · UTC+0");
  });
  it("adds a saved zone outside the list with its IANA id and offset", () => {
    const options = zoneOptions("Asia/Kolkata", AT, "en");
    expect(options).toHaveLength(11);
    expect(options[10]).toEqual({ value: "Asia/Kolkata", label: "Asia/Kolkata · UTC+5:30" });
  });
  it("follows daylight saving time", () => {
    expect(offsetLabel("Europe/London", new Date("2026-07-01T00:00:00Z"))).toBe("UTC+1");
  });
});

describe("time store", () => {
  const values = parseTimeValues({});
  it("writes each change with its key and keeps it", async () => {
    const persist = vitest.fn(async (_: TimeChange) => true);
    const store = createTimeStore(values, persist);
    await store.change({ key: "notify.quiet_hours", value: { from: "22:00", to: "06:30" } });
    expect(persist).toHaveBeenCalledWith({
      key: "notify.quiet_hours",
      value: { from: "22:00", to: "06:30" },
    });
    expect(store.state().values.quiet).toEqual({ from: "22:00", to: "06:30" });
    expect(store.state().changedZone).toBeNull();
  });
  it("shows the confirmation only after a zone write succeeds", async () => {
    const store = createTimeStore(values, async () => true);
    const done = store.change({ key: "calendar.time_zone", value: "Asia/Tokyo" });
    expect(store.state().changedZone).toBeNull();
    await done;
    expect(store.state().changedZone).toBe("Asia/Tokyo");
  });
  it("puts the saved value back on failure, marks the card and retries", async () => {
    let succeed = false;
    const store = createTimeStore(values, async () => succeed);
    await store.change({ key: "calendar.time_zone", value: "Asia/Tokyo" });
    expect(store.state().values.zone).toBe("Asia/Ho_Chi_Minh");
    expect(store.state().failed.has("zone")).toBe(true);
    expect(store.state().changedZone).toBeNull();
    succeed = true;
    await store.retry("zone");
    expect(store.state().values.zone).toBe("Asia/Tokyo");
    expect(store.state().failed.has("zone")).toBe(false);
  });
  it("writes in order and does not undo a newer change when an older write fails", async () => {
    const seen: unknown[] = [];
    const store = createTimeStore(values, async (change) => {
      seen.push(change.value);
      return change.value !== "02:00";
    });
    const first = store.change({ key: "notify.morning_digest_time", value: "02:00" });
    const second = store.change({ key: "notify.morning_digest_time", value: "21:00" });
    await Promise.all([first, second]);
    expect(seen).toEqual(["02:00", "21:00"]);
    expect(store.state().values.morning).toBe("21:00");
    expect(store.state().failed.has("quiet")).toBe(false);
  });
});

describe("writes", () => {
  it("PUTs the key and value to the settings route", async () => {
    const f = vitest.fn(async () =>
      ok({
        key: "notify.todo_digest_enabled",
        direction: "tightening",
        effectiveFrom: "2026-11-28T02:35:00.000Z",
      }),
    );
    expect(await persistTimeChange({ key: "notify.todo_digest_enabled", value: false }, f)).toBe(
      true,
    );
    expect(f).toHaveBeenCalledWith(
      "/api/settings",
      expect.objectContaining({
        method: "PUT",
        body: JSON.stringify({ key: "notify.todo_digest_enabled", value: false }),
      }),
    );
    expect(
      await persistTimeChange(
        { key: "notify.todo_digest_enabled", value: true },
        async () => new Response("{}", { status: 400 }),
      ),
    ).toBe(false);
  });
});

const sub = { endpoint: "https://push.example.test/1", keys: { p256dh: "BAb", auth: "a" } };
function browser(over: Partial<PushBrowser> = {}): PushBrowser & { removed: number } {
  const result = {
    removed: 0,
    permission: () => "granted" as NotificationPermission,
    requestPermission: async () => "granted" as NotificationPermission,
    subscribe: async () => sub,
    getSubscription: async () => ({
      endpoint: sub.endpoint,
      unsubscribe: async () => {
        result.removed += 1;
        return true;
      },
    }),
    ...over,
  };
  return result;
}

describe("browser push", () => {
  it("is on only with permission and a subscription", async () => {
    expect(await readPushState(browser())).toBe(true);
    expect(await readPushState(browser({ getSubscription: async () => null }))).toBe(false);
    expect(await readPushState(browser({ permission: () => "default" }))).toBe(false);
    expect(
      await readPushState(
        browser({
          getSubscription: async () => {
            throw new Error("unsupported");
          },
        }),
      ),
    ).toBe(false);
  });
  it("subscribes through the gateway routes", async () => {
    const urls: string[] = [];
    const res = await turnPushOn(browser(), async (url) => {
      urls.push(url);
      return url.endsWith("public-key") ? ok({ publicKey: "k" }) : ok({ id: "p1" });
    });
    expect(res).toEqual({ ok: true });
    expect(urls).toEqual(["/api/push/public-key", "/api/push/subscriptions"]);
  });
  it("names the browser setting when the permission is refused", async () => {
    const res = await turnPushOn(browser({ requestPermission: async () => "denied" }), async () =>
      ok({}),
    );
    expect(res).toEqual({ ok: false, errorKey: "settings.time.push_blocked" });
  });
  it("reports another failure as a save failure", async () => {
    const res = await turnPushOn(browser(), async () => new Response("{}", { status: 503 }));
    expect(res).toEqual({ ok: false, errorKey: "settings.save_failed" });
  });
  it("turns off by deleting the endpoint, then unsubscribing the browser", async () => {
    const b = browser();
    const f = vitest.fn(async () => new Response(null, { status: 204 }));
    expect(await turnPushOff(b, f)).toEqual({ ok: true });
    expect(f).toHaveBeenCalledWith(
      "/api/push/subscriptions",
      expect.objectContaining({
        method: "DELETE",
        body: JSON.stringify({ endpoint: sub.endpoint }),
      }),
    );
    expect(b.removed).toBe(1);
  });
  it("keeps the browser subscription when the server refuses", async () => {
    const b = browser();
    const res = await turnPushOff(b, async () => new Response("{}", { status: 500 }));
    expect(res).toEqual({ ok: false, errorKey: "settings.save_failed" });
    expect(b.removed).toBe(0);
  });
});

const noop = () => undefined;
const base: TimeViewProps = {
  locale: "en",
  status: "ready",
  values: parseTimeValues({ "notify.evening_digest_time": "21:00" }),
  changedZone: null,
  browserZone: "Asia/Bangkok",
  now: AT,
  failed: new Set(),
  push: { on: false, busy: false, errorKey: null },
  actions: {
    onRefresh: noop,
    onRetry: noop,
    onZone: noop,
    onTime: noop,
    onDigest: noop,
    onPush: noop,
  },
};
const render = (over: Partial<TimeViewProps> = {}) =>
  renderToStaticMarkup(h(SettingsTimeView, { ...base, ...over }));

describe("time view", () => {
  it("draws the two cards of the artboard", () => {
    const html = render();
    expect(html).toContain(en["settings.time.zone_title"]);
    expect(html).toContain(en["settings.time.zone_help"]);
    expect(html).toContain(en["settings.time.zone_label"]);
    expect(html).toContain("<strong>Asia/Bangkok</strong>");
    expect(html).toContain(en["settings.time.browser_after"]);
    expect(html).toContain(en["settings.time.quiet_title"]);
    expect(html.match(/type="time"/g)).toHaveLength(4);
    for (const value of ["23:00", "06:30", "07:00", "21:00"])
      expect(html).toContain(`value="${value}"`);
    expect(html.match(/role="switch"/g)).toHaveLength(2);
    expect(html).toContain('aria-checked="true"');
    expect(html).toContain('aria-checked="false"');
    expect(html).not.toContain('role="status"');
  });
  it("lists the five re-synced lines after a zone change", () => {
    const html = render({ changedZone: "Asia/Tokyo" });
    expect(html).toContain('role="status"');
    expect(html).toContain("Switched to Japan (Tokyo) · UTC+9. I re-synced:");
    for (const line of ["schedule", "quiet", "calendar", "closing", "records"])
      expect(html).toContain(en[`settings.time.resync.${line}` as keyof typeof en]);
  });
  it("never promises a question in the browser zone sentence", () => {
    expect(vi["settings.time.browser_after"]).not.toContain("hỏi");
    expect(en["settings.time.browser_after"]).not.toContain("ask");
  });
  it("shows the alert under the failed card and the push refusal", () => {
    expect(render({ failed: new Set(["zone"]) })).toContain('role="alert"');
    const html = render({
      push: { on: false, busy: false, errorKey: "settings.time.push_blocked" },
    });
    expect(html).toContain(en["settings.time.push_blocked"]);
  });
  it("has loading and error states, in both languages", () => {
    expect(render({ status: "loading" })).toContain(en["settings.loading"]);
    expect(render({ status: "error" })).toContain(en["settings.error"]);
    expect(render({ locale: "vi" })).toContain(vi["settings.time.quiet_title"]);
  });
});
