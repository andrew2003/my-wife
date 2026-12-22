import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import en from "../locales/en.json";
import vi from "../locales/vi.json";
import { PrivacyView } from "../components/privacy-view";
import { NAV_ITEMS } from "../lib/nav";
import {
  CONSENT_TEXT_VERSION,
  grantConsent,
  loadConsents,
  requestDeletion,
  requestExport,
  revokeConsent,
  revokeConsentOutcome,
} from "../lib/privacy";

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("consents", () => {
  it("loads records and reports the error state", async () => {
    const rec = {
      kind: "camera",
      textVersion: 1,
      grantedAt: "2026-11-01T00:00:00.000Z",
      revokedAt: null,
    };
    const ok = await loadConsents((async () =>
      json(200, { ok: true, data: { consents: [rec] } })) as never);
    expect(ok).toEqual({ status: "ready", consents: [rec] });
    expect((await loadConsents((async () => json(500, {})) as never)).status).toBe("error");
  });

  it("grants with the text version and revokes by kind", async () => {
    const calls: unknown[] = [];
    const f = (async (url: string, init?: RequestInit) => {
      calls.push([url, init?.method, init?.body ? JSON.parse(String(init.body)) : null]);
      return json(200, { ok: true, data: {} });
    }) as never;
    expect(await grantConsent("email", f)).toBe(true);
    expect(await revokeConsent("email", f)).toBe(true);
    expect(calls).toEqual([
      ["/api/consents", "POST", { kind: "email", textVersion: CONSENT_TEXT_VERSION }],
      ["/api/consents/email", "DELETE", null],
    ]);
    expect(await revokeConsent("email", (async () => json(500, {})) as never)).toBe(false);
  });
});

describe("export", () => {
  it("returns the link and expiry, or an error", async () => {
    const data = { downloadUrl: "https://x.test/exports/t", expiresAt: "2026-12-01T00:00:00.000Z" };
    const f = (async (url: string, init?: RequestInit) => {
      expect([url, init?.method]).toEqual(["/api/export", "POST"]);
      return json(200, { ok: true, data });
    }) as never;
    expect(await requestExport(f)).toEqual({ status: "ready", ...data });
    expect((await requestExport((async () => json(500, {})) as never)).status).toBe("error");
  });
});

describe("deletion", () => {
  it("sends the typed confirmation and maps outcomes", async () => {
    const calls: unknown[] = [];
    const f = (async (url: string, init?: RequestInit) => {
      calls.push([url, init?.method, JSON.parse(String(init?.body))]);
      return json(200, { ok: true, data: { state: "closing", exportOffered: true } });
    }) as never;
    expect(await requestDeletion("me@x.test", f)).toEqual({ status: "done", state: "closing" });
    expect(calls).toEqual([["/api/account/deletion", "POST", { confirmation: "me@x.test" }]]);
    const bad = await requestDeletion("no", (async () =>
      json(400, { ok: false, error: "identity.deletion_not_confirmed" })) as never);
    expect(bad).toEqual({ status: "not_confirmed" });
    expect((await requestDeletion("a", (async () => json(503, {})) as never)).status).toBe("error");
  });
});

const base = {
  locale: "en",
  status: "ready",
  consents: [
    { kind: "google_sync", textVersion: 1, grantedAt: "2026-11-01T00:00:00.000Z", revokedAt: null },
  ],
  exportState: { status: "idle" },
  deletionState: "idle",
  confirmOpen: false,
  onGrant: () => {},
  onRevoke: () => {},
  onExport: () => {},
  onOpenConfirm: () => {},
  onCancelConfirm: () => {},
  onDelete: () => {},
  onRefresh: () => {},
} as const;
const render = (over: Record<string, unknown> = {}) =>
  renderToStaticMarkup(createElement(PrivacyView, { ...base, ...over } as never));

describe("required consents in the web", () => {
  it("shows no revoke button for camera, email and bank, only a required label", () => {
    const rec = (kind: string) => ({
      kind,
      textVersion: 1,
      grantedAt: "2026-11-01T00:00:00.000Z",
      revokedAt: null,
    });
    const html = render({ consents: ["camera", "email", "bank"].map(rec) });
    expect(html).not.toContain(en["privacy.consent.revoke"]);
    expect(html.split(en["privacy.consent.required"]).length - 1).toBeGreaterThanOrEqual(3);
  });

  it("a 409 on revoke is an inline notice, not the error screen", async () => {
    const f = (async () =>
      json(409, { ok: false, error: { code: "identity.consent_required" } })) as never;
    expect(await revokeConsentOutcome("camera", f)).toBe("required");
    const html = render({ consentNotice: "required" });
    expect(html).toContain(en["privacy.consent.required_notice"]);
    expect(html).toContain(en["privacy.consent.title"]);
    expect(await revokeConsentOutcome("camera", (async () => json(500, {})) as never)).toBe(
      "error",
    );
  });
});

describe("PrivacyView", () => {
  it("shows every consent with grant or revoke, export and deletion", () => {
    const html = render();
    expect(html).toContain(en["privacy.consent.camera"]);
    expect(html).toContain(en["privacy.consent.google_sync"]);
    expect(html).toContain(en["privacy.consent.revoke"]);
    expect(html).toContain(en["privacy.consent.grant"]);
    expect(html).toContain(en["privacy.export.button"]);
    expect(html).toContain(en["privacy.delete.open"]);
    expect(html).not.toContain(en["privacy.delete.confirm"]);
  });

  it("asks for explicit confirmation before deletion", () => {
    const html = render({ confirmOpen: true });
    expect(html).toContain(en["privacy.delete.warning"]);
    expect(html).toContain(en["privacy.delete.confirm"]);
    expect(html).toContain('name="confirmation"');
  });

  it("shows the export link and the closing outcome", () => {
    const html = render({
      exportState: { status: "ready", downloadUrl: "https://x.test/e", expiresAt: "2026-12-01" },
      deletionState: "closing",
    });
    expect(html).toContain("https://x.test/e");
    expect(html).toContain(en["privacy.delete.closing"]);
  });

  it("has loading and error states", () => {
    expect(render({ status: "loading" })).toContain(en["privacy.loading"]);
    const err = render({ status: "error" });
    expect(err).toContain(en["privacy.error"]);
    expect(err).toContain(en["privacy.retry"]);
  });

  it("keeps locales in sync and adds a navigation entry", () => {
    const names = (o: Record<string, string>) => Object.keys(o).sort();
    expect(names(vi)).toEqual(names(en));
    expect(NAV_ITEMS.map((i) => i.href)).toContain("/settings/privacy");
  });
});

describe("evidence consent wording (Q-0038)", () => {
  const record = (textVersion: number) => ({
    kind: "evidence",
    textVersion,
    grantedAt: "2026-11-01T00:00:00.000Z",
    revokedAt: null,
  });

  it("says that the files are sent to the AI provider", () => {
    expect(vi["privacy.consent.evidence"]).toBe("Tệp bằng chứng gửi tới nhà cung cấp AI");
    expect(vi["privacy.consent.evidence.help"]).toBe(
      "Cho phép ứng dụng gửi tệp bằng chứng bạn tải lên tới nhà cung cấp AI của bạn để đọc.",
    );
    expect(en["privacy.consent.evidence"]).toBe("Evidence files sent to your AI provider");
    expect(en["privacy.consent.evidence.help"]).toBe(
      "Lets the app send evidence files you upload to your AI provider to be read.",
    );
  });

  it("grants evidence under text version 2 and the other consents under version 1", async () => {
    const sent: unknown[] = [];
    const f = (async (_url: string, init?: RequestInit) => {
      sent.push(JSON.parse(String(init?.body)));
      return json(200, { ok: true, data: {} });
    }) as never;
    await grantConsent("evidence", f);
    await grantConsent("google_sync", f);
    expect(sent).toEqual([
      { kind: "evidence", textVersion: 2 },
      { kind: "google_sync", textVersion: 1 },
    ]);
  });

  it("shows a consent to the old wording as not allowed, with the grant button", () => {
    const html = render({ consents: [record(1)] });
    expect(html).not.toContain(en["privacy.consent.on"]);
    expect(html).not.toContain(en["privacy.consent.revoke"]);
    expect(html).toContain(en["privacy.consent.grant"]);
  });

  it("shows a consent to the new wording as allowed", () => {
    const html = render({ consents: [record(2)] });
    expect(html).toContain(en["privacy.consent.on"]);
    expect(html).toContain(en["privacy.consent.revoke"]);
  });
});
