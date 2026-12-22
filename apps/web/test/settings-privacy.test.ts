import { CONSENT_KINDS, type ConsentKind } from "@my-wife/contracts";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi as vitest } from "vitest";
import { SettingsPrivacyView } from "../components/settings-privacy-view";
import { createSignOut } from "../lib/account";
import { translate, type Locale } from "../lib/i18n";
import {
  createPrivacyStore,
  isAgreed,
  type CameraAccess,
  type PrivacyState,
} from "../lib/settings-privacy";
import en from "../locales/en.json";
import vi from "../locales/vi.json";
import { fail, fakeGateway, ok, type Routes } from "./settings-fake";

const record = (kind: ConsentKind, textVersion = 1, revokedAt: string | null = null) => ({
  kind,
  textVersion,
  grantedAt: "2026-11-01T00:00:00.000Z",
  revokedAt,
});
const SEEDED = [
  record("camera"),
  record("wake_photo"),
  record("evidence", 2),
  record("email"),
  record("bank"),
  record("google_sync"),
];
const routes = (consents = SEEDED, values: Record<string, unknown> = {}): Routes => ({
  "GET /api/consents": ok({ consents }),
  "GET /api/settings": ok({ values }),
});

function fakeCamera(
  opts: { permission?: PermissionState; error?: string; neverReports?: boolean } = {},
) {
  const stop = vitest.fn();
  const unwatch = vitest.fn();
  let listener: (state: PermissionState) => void = () => undefined;
  const asked: MediaStreamConstraints[] = [];
  const camera: CameraAccess = {
    getUserMedia: async (constraints) => {
      asked.push(constraints);
      if (opts.error) throw Object.assign(new Error(opts.error), { name: opts.error });
      return { getTracks: () => [{ stop }, { stop }] } as unknown as MediaStream;
    },
    watch: async (onState) => {
      listener = onState;
      if (!opts.neverReports) onState(opts.permission ?? "granted");
      return unwatch;
    },
  };
  return { camera, stop, unwatch, asked, change: (s: PermissionState) => listener(s) };
}

async function setup(table: Routes, cameraOpts: Parameters<typeof fakeCamera>[0] = {}) {
  const gateway = fakeGateway(table);
  const cam = fakeCamera(cameraOpts);
  let state!: PrivacyState;
  const store = createPrivacyStore((s) => (state = s), {
    fetch: gateway.fetch,
    camera: cam.camera,
  });
  await store.start();
  return { gateway, cam, store, state: () => state ?? store.state() };
}

const noop = () => undefined;
const render = (state: PrivacyState, locale: Locale = "en", over: Record<string, unknown> = {}) =>
  renderToStaticMarkup(
    h(SettingsPrivacyView, {
      locale,
      state,
      email: "demo@example.test",
      signOutState: "idle",
      actions: { onToggle: noop, onGrantCamera: noop, onRetry: noop, onSignOut: noop },
      ...over,
    }),
  );
/** The markup of the switches, in order: [checked, markup]. */
const switches = (html: string) =>
  [...html.matchAll(/<button[^>]*role="switch"[^>]*>.*?<\/button>/g)].map((m) => ({
    on: m[0].includes('aria-checked="true"'),
    busy: m[0].includes('aria-busy="true"'),
    html: m[0],
  }));
const onKinds = (html: string) => CONSENT_KINDS.filter((_, i) => switches(html)[i]?.on);
const esc = (text: string) => renderToStaticMarkup(h("i", null, text)).slice(3, -4);
const text = (key: keyof typeof en, locale: Locale = "en") => esc(translate(locale, key));

describe("state of a consent", () => {
  it.each(CONSENT_KINDS)("%s: none, revoked and current", (kind) => {
    const current = kind === "evidence" ? 2 : 1;
    expect(isAgreed([], kind)).toBe(false);
    expect(isAgreed([record(kind, current, "2026-12-01T00:00:00.000Z")], kind)).toBe(false);
    expect(isAgreed([record(kind, current)], kind)).toBe(true);
  });
  it("does not count evidence agreed under version 1", () => {
    expect(isAgreed([record("evidence", 1)], "evidence")).toBe(false);
  });
});

describe("the two cards", () => {
  it("shows seven switches in the order of the contract, on as recorded", async () => {
    const { state } = await setup(routes());
    const html = render(state());
    expect(html).toContain(text("settings.privacy.title"));
    expect(html).toContain(text("settings.privacy.help"));
    const labels = [
      "settings.privacy.camera",
      "settings.privacy.wake_photo",
      "privacy.consent.evidence",
      "settings.privacy.email",
      "privacy.consent.bank",
      "settings.privacy.google_sync",
      "settings.privacy.apple_calendar_sync",
    ] as const;
    expect(switches(html)).toHaveLength(7);
    labels.forEach((key, i) => expect(switches(html)[i]?.html).toContain(text(key)));
    expect(switches(html)[0]?.html).toContain(text("settings.privacy.camera.note"));
    expect(switches(html)[1]?.html).toContain("Deleted after grading");
    expect(switches(html)[4]?.html).toContain(text("privacy.consent.bank.help"));
    expect(onKinds(html)).toEqual(CONSENT_KINDS.filter((k) => k !== "apple_calendar_sync"));
    expect(html).not.toContain('role="alert"');
  });
  it("shows all switches off without records", async () => {
    const { state } = await setup(routes([]));
    expect(onKinds(render(state()))).toEqual([]);
  });
  it("takes the three numbers from the settings", async () => {
    const { state } = await setup(
      routes(SEEDED, {
        "routine.retention.failed_wake_photo_hours": 7,
        "evidence.retention_days": 11,
        "ingest.mail_retention_days": 13,
      }),
    );
    const html = render(state());
    expect(switches(html)[1]?.html).toContain("at most 7 hours");
    expect(switches(html)[2]?.html).toContain("deleted 11 days after");
    expect(switches(html)[3]?.html).toContain("deleted after 13 days");
  });
  it("uses the registry default for a missing or invalid setting", async () => {
    const { state } = await setup(routes(SEEDED, { "evidence.retention_days": "soon" }));
    const html = render(state());
    expect(html).toContain("at most 24 hours");
    expect(html).toContain("deleted 30 days after");
    expect(html).toContain("deleted after 90 days");
  });
  it("shows the account row with the email and sign out, and nothing to export or delete", async () => {
    const { state } = await setup(routes());
    const html = render(state());
    for (const key of [
      "settings.privacy.account",
      "settings.privacy.account.gmail",
      "topbar.sign_out",
    ] as const)
      expect(html).toContain(text(key));
    expect(html).toContain("demo@example.test");
    for (const key of [
      "privacy.export.button",
      "privacy.export.title",
      "privacy.delete.open",
      "privacy.delete.title",
    ] as const)
      expect(html).not.toContain(text(key));
    expect(html).not.toContain("/onboarding");
  });
  it("speaks Vietnamese", async () => {
    const { state } = await setup(routes());
    const html = render(state(), "vi");
    expect(html).toContain(text("settings.privacy.title", "vi"));
    expect(html).toContain("tối đa 24 giờ");
  });
  it("shows the skeleton while loading, and the account card without waiting", () => {
    const store = createPrivacyStore(noop, {
      fetch: fakeGateway({}).fetch,
      camera: fakeCamera().camera,
    });
    const html = render(store.state());
    expect(html).toContain("mw-skeleton");
    expect(html).toContain("demo@example.test");
    expect(switches(html)).toHaveLength(0);
  });
  it.each(["GET /api/consents", "GET /api/settings"])(
    "shows an error with retry when %s fails, then recovers",
    async (route) => {
      const table = routes();
      const good = table[route] as never;
      table[route] = [{ status: 500, body: {} }, good];
      const { state, store } = await setup(table);
      const html = render(state());
      expect(html).toContain(text("settings.retry"));
      expect(switches(html)).toHaveLength(0);
      await store.load();
      expect(switches(render(state()))).toHaveLength(7);
    },
  );
});

describe("switching", () => {
  it("revokes, and changes only after the answer", async () => {
    const { state, store, gateway } = await setup({
      ...routes(),
      "DELETE /api/consents/google_sync": ok({ kind: "google_sync", revoked: true }),
    });
    const pending = store.toggle("google_sync");
    expect(switches(render(state()))[5]).toMatchObject({ on: true, busy: true });
    await store.toggle("evidence");
    await pending;
    expect(switches(render(state()))[5]).toMatchObject({ on: false, busy: false });
    expect(gateway.sent("DELETE")).toEqual(["/api/consents/google_sync"]);
  });
  it("grants with the current text version, also for evidence agreed under version 1", async () => {
    const { state, store, gateway } = await setup({
      ...routes([record("evidence", 1)]),
      "POST /api/consents": ok({ consent: record("evidence", 2) }),
    });
    expect(onKinds(render(state()))).toEqual([]);
    await store.toggle("evidence");
    expect(gateway.calls.find((c) => c.method === "POST")?.body).toEqual({
      kind: "evidence",
      textVersion: 2,
    });
    expect(onKinds(render(state()))).toEqual(["evidence"]);
  });
  it.each(["camera", "email", "bank"] as const)(
    "makes no call for the required %s that is on, and says so under its row",
    async (kind) => {
      const { state, store, gateway } = await setup(routes());
      await store.toggle(kind);
      expect(gateway.sent("DELETE")).toEqual([]);
      expect(gateway.sent("POST")).toEqual([]);
      const html = render(state());
      expect(onKinds(html)).toContain(kind);
      expect(html.match(/class="settings-alert"/g)).toHaveLength(1);
      expect(html).toContain(text("privacy.consent.required_notice"));
    },
  );
  it("can switch on a required consent that is missing", async () => {
    const { state, store } = await setup({
      ...routes([]),
      "POST /api/consents": ok({ consent: record("bank") }),
    });
    await store.toggle("bank");
    expect(onKinds(render(state()))).toEqual(["bank"]);
  });
  it("keeps wake-up photos on when identity refuses at commit", async () => {
    const { state, store } = await setup({
      ...routes(),
      "DELETE /api/consents/wake_photo": fail("identity.consent_required", 409),
    });
    await store.toggle("wake_photo");
    const html = render(state());
    expect(onKinds(html)).toContain("wake_photo");
    expect(html).toContain(text("settings.privacy.wake_commit"));
    expect(html.match(/class="settings-alert"/g)).toHaveLength(1);
  });
  it.each([
    ["503", fail("identity.wake_level_unavailable", 503)],
    ["network", "network" as const],
  ])("keeps a %s failure in its own row until the next press", async (_name, reply) => {
    const { state, store } = await setup({
      ...routes(),
      "DELETE /api/consents/wake_photo": reply,
      "DELETE /api/consents/google_sync": ok({ kind: "google_sync", revoked: true }),
    });
    await store.toggle("wake_photo");
    let html = render(state());
    expect(onKinds(html)).toContain("wake_photo");
    expect(html.match(/class="settings-alert"/g)).toHaveLength(1);
    const row = html.indexOf(text("settings.privacy.wake_photo"));
    const alert = html.indexOf(text("settings.save_failed"));
    expect(alert).toBeGreaterThan(row);
    expect(alert).toBeLessThan(html.indexOf(text("privacy.consent.evidence")));
    await store.toggle("google_sync");
    html = render(state());
    expect(onKinds(html)).not.toContain("google_sync");
    expect(html).toContain(text("settings.save_failed"));
  });
});

describe("camera", () => {
  it("shows the camera off with the alert when the permission is denied", async () => {
    const { state, cam } = await setup(routes(), { permission: "denied" });
    let html = render(state());
    expect(onKinds(html)).not.toContain("camera");
    expect(html).toContain(text("settings.privacy.camera_blocked"));
    expect(html).toContain(text("settings.privacy.camera_grant"));
    cam.change("granted");
    html = render(state());
    expect(onKinds(html)).toContain("camera");
    expect(html).not.toContain('role="alert"');
  });
  it.each([{ permission: "prompt" as const }, { neverReports: true }])(
    "is not blocked on %o",
    async (opts) => {
      const { state } = await setup(routes(), opts);
      expect(onKinds(render(state()))).toContain("camera");
    },
  );
  it("stops every track and posts nothing when the consent counts", async () => {
    const { state, store, cam, gateway } = await setup(routes(), { permission: "denied" });
    await store.grantCamera();
    expect(cam.asked).toEqual([{ video: true }]);
    expect(cam.stop).toHaveBeenCalledTimes(2);
    expect(gateway.sent("POST")).toEqual([]);
    expect(onKinds(render(state()))).toContain("camera");
  });
  it("posts the consent when it is missing, from the switch", async () => {
    const { state, store, cam, gateway } = await setup(
      { ...routes([]), "POST /api/consents": ok({ consent: record("camera") }) },
      { permission: "prompt" },
    );
    await store.toggle("camera");
    expect(cam.stop).toHaveBeenCalledTimes(2);
    expect(gateway.calls.find((c) => c.method === "POST")?.body).toEqual({
      kind: "camera",
      textVersion: 1,
    });
    expect(onKinds(render(state()))).toEqual(["camera"]);
  });
  it("keeps the alert and adds the site-settings step while still refused", async () => {
    const { state, store, gateway } = await setup(routes([]), { error: "NotAllowedError" });
    await store.grantCamera();
    const html = render(state());
    expect(html).toContain(text("settings.privacy.camera_blocked"));
    expect(html.indexOf(text("onboarding.connect.error.camera.blocked"))).toBeGreaterThan(
      html.indexOf(text("settings.privacy.camera_grant")),
    );
    expect(gateway.sent("POST")).toEqual([]);
  });
  it("says that the device has no camera", async () => {
    const { state, store } = await setup(routes([]), { error: "NotFoundError" });
    await store.grantCamera();
    const html = render(state());
    expect(html).toContain(text("settings.privacy.camera_missing"));
    expect(html).not.toContain(text("settings.privacy.camera_blocked"));
  });
  it("shows the save failure when the grant is not stored", async () => {
    const { state, store } = await setup({
      ...routes([]),
      "POST /api/consents": fail("identity.consent_text_outdated", 409),
    });
    await store.grantCamera();
    expect(render(state())).toContain(text("settings.save_failed"));
  });
  it("stops listening when the screen goes away", async () => {
    const { store, cam } = await setup(routes());
    store.stop();
    expect(cam.unwatch).toHaveBeenCalled();
  });
});

describe("sign out", () => {
  it("is busy, then leaves for the start page", async () => {
    const states: string[] = [];
    const leave = vitest.fn();
    const signOut = createSignOut(
      (s) => states.push(s),
      leave,
      fakeGateway({
        "POST /api/auth/sign-out": ok({}),
      }).fetch,
    );
    await signOut();
    expect(states).toEqual(["busy"]);
    expect(leave).toHaveBeenCalledWith("/");
  });
  it("reports a failure and stays", async () => {
    const states: string[] = [];
    const leave = vitest.fn();
    await createSignOut((s) => states.push(s), leave, fakeGateway({}).fetch)();
    expect(states).toEqual(["busy", "failed"]);
    expect(leave).not.toHaveBeenCalled();
    const store = createPrivacyStore(noop, {
      fetch: fakeGateway({}).fetch,
      camera: fakeCamera().camera,
    });
    const html = render(store.state(), "en", { signOutState: "failed" });
    expect(html).toContain(text("topbar.sign_out_failed"));
    expect(render(store.state(), "en", { signOutState: "busy" })).toContain(
      text("topbar.signing_out"),
    );
  });
});

describe("old page", () => {
  it("redirects to the section", async () => {
    vitest.doMock("next/navigation", () => ({
      redirect: (url: string) => {
        throw new Error(`redirect:${url}`);
      },
    }));
    const page = await import("../app/settings/privacy/page");
    expect(() => (page.default as () => never)()).toThrow("redirect:/settings?section=privacy");
    vitest.doUnmock("next/navigation");
  });
});

describe("locales", () => {
  it("has the same privacy keys in vi and en", () => {
    const keys = (o: object) => Object.keys(o).filter((k) => k.startsWith("settings.privacy."));
    expect(keys(vi).sort()).toEqual(keys(en).sort());
    expect(keys(en)).toHaveLength(19);
  });
});
