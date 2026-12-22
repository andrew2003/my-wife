import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import {
  ConsentGrantResponseSchema,
  ConsentKindSchema,
  ConsentRevokeResponseSchema,
  type EventEnvelope,
  type RoutineLevel,
} from "@my-wife/contracts";
import {
  createApp,
  createConsentStore,
  createMemoryStore,
  effectiveSupervisionLevel,
} from "../src/index";

const A = { "x-user-id": "ua" };
const B = { "x-user-id": "ub" };

function setup(
  textVersions?: Record<string, number>,
  wakeUpLevel?: (userId: string) => Promise<RoutineLevel | undefined>,
) {
  let clock = new Date("2026-01-01T00:00:00Z");
  const events: EventEnvelope[] = [];
  const consentStore = createConsentStore();
  const config = loadConfig({ SESSION_SECRET: "s".repeat(32) });
  const store = createMemoryStore();
  const app = createApp(config, {
    store,
    consentStore,
    consentTextVersions: textVersions,
    wakeUpLevel,
    now: () => clock,
    publish: (e) => void events.push(e),
  });
  return { app, events, consentStore, store, tick: (d: Date) => (clock = d) };
}
type App = ReturnType<typeof setup>["app"];
const grant = (app: App, kind: string, textVersion = 1, headers = A) =>
  app.inject({ method: "POST", url: "/consents", headers, payload: { kind, textVersion } });
const revoke = (app: App, kind: string, headers = A) =>
  app.inject({ method: "DELETE", url: `/consents/${kind}`, headers });
const check = (app: App, kind: string, headers = A) =>
  app.inject({ method: "GET", url: `/consents/${kind}/check`, headers });

describe("consents", () => {
  it("rejects unauthenticated and invalid requests", async () => {
    const { app } = setup();
    expect((await app.inject({ method: "GET", url: "/consents" })).statusCode).toBe(401);
    expect((await grant(app, "nope")).statusCode).toBe(400);
    expect((await revoke(app, "nope")).statusCode).toBe(400);
  });

  it("is not granted until the user grants it", async () => {
    const { app } = setup();
    const res = await check(app, "email");
    expect(res.json().data).toMatchObject({ kind: "email", granted: false });
  });

  it("answers a camera grant with the contract body", async () => {
    const { app } = setup();
    const res = await grant(app, "camera");
    expect(res.statusCode).toBe(200);
    expect(ConsentGrantResponseSchema.parse(res.json())).toEqual(res.json());
    expect(res.json().data.consent).toEqual({
      kind: "camera",
      textVersion: 1,
      grantedAt: "2026-01-01T00:00:00.000Z",
      revokedAt: null,
    });
  });

  it("answers an outdated text version with the contract body", async () => {
    const { app, events } = setup({ camera: 2 });
    const res = await grant(app, "camera", 1);
    expect(res.statusCode).toBe(409);
    expect(ConsentGrantResponseSchema.parse(res.json())).toEqual({
      ok: false,
      error: { code: "identity.consent_text_outdated" },
    });
    expect(events).toHaveLength(0);
  });

  it("grants, lists and emits consent.granted", async () => {
    const { app, events } = setup();
    expect((await grant(app, "email")).statusCode).toBe(200);
    const list = (await app.inject({ method: "GET", url: "/consents", headers: A })).json();
    expect(list.data.consents).toEqual([
      { kind: "email", textVersion: 1, grantedAt: "2026-01-01T00:00:00.000Z", revokedAt: null },
    ]);
    expect((await check(app, "email")).json().data.granted).toBe(true);
    expect(events.map((e) => [e.type, e.userId])).toEqual([["consent.granted", "ua"]]);
    expect(events[0]?.payload).toEqual({ kind: "email", textVersion: 1 });
  });

  it("revoking email makes mail arrival rejected (check says not granted)", async () => {
    const { app, events, tick } = setup();
    await grant(app, "email");
    tick(new Date("2026-01-02T00:00:00Z"));
    expect((await revoke(app, "email")).statusCode).toBe(200);
    const res = await check(app, "email");
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({ granted: false, reason: "revoked" });
    expect(events.at(-1)?.type).toBe("consent.revoked");
    const list = (await app.inject({ method: "GET", url: "/consents", headers: A })).json();
    expect(list.data.consents[0].revokedAt).toBe("2026-01-02T00:00:00.000Z");
  });

  it("revoking something never granted is a no-op without an event", async () => {
    const { app, events } = setup();
    expect((await revoke(app, "bank")).statusCode).toBe(200);
    expect(events).toHaveLength(0);
  });

  it("keeps an audit trail of grants and revocations", async () => {
    const { app, consentStore } = setup();
    await grant(app, "camera");
    await revoke(app, "camera");
    await grant(app, "camera");
    const audit = await consentStore.listAudit("ua");
    expect(audit.map((a) => a.action)).toEqual(["granted", "revoked", "granted"]);
    const res = await app.inject({ method: "GET", url: "/consents/audit", headers: A });
    expect(res.json().data.audit).toHaveLength(3);
  });

  it("a consent text change requires consent again", async () => {
    const { app } = setup({ camera: 2 });
    expect((await grant(app, "camera", 1)).statusCode).toBe(409);
    expect((await grant(app, "camera", 2)).statusCode).toBe(200);
  });

  it("a stale text version is not granted after the text changes", async () => {
    const store = createConsentStore();
    const config = loadConfig({ SESSION_SECRET: "s".repeat(32) });
    const v1 = createApp(config, { consentStore: store });
    await grant(v1, "camera", 1);
    const v2 = createApp(config, { consentStore: store, consentTextVersions: { camera: 2 } });
    expect((await check(v2, "camera")).json().data).toMatchObject({
      granted: false,
      reason: "text_outdated",
      requiredTextVersion: 2,
    });
  });

  it("isolates users", async () => {
    const { app } = setup();
    await grant(app, "email");
    expect((await check(app, "email", B)).json().data.granted).toBe(false);
  });

  it("revoked camera makes monitoring unavailable and drops the level to no_camera", async () => {
    const { app } = setup();
    const ask = (requested: string) =>
      app.inject({
        method: "POST",
        url: "/consents/supervision-level",
        headers: A,
        payload: { requested },
      });
    expect((await ask("full")).json().data).toMatchObject({
      level: "no_camera",
      cameraAvailable: false,
    });
    await grant(app, "camera");
    expect((await ask("full")).json().data).toMatchObject({ level: "full", cameraAvailable: true });
    await revoke(app, "camera");
    expect((await ask("full")).json().data).toMatchObject({
      level: "no_camera",
      cameraAvailable: false,
    });
    expect((await ask("checklist_only")).json().data.level).toBe("checklist_only");
    expect((await ask("bogus")).statusCode).toBe(400);
  });
});

describe("effectiveSupervisionLevel", () => {
  it.each([
    ["full", true, "full"],
    ["full", false, "no_camera"],
    ["graduated", false, "no_camera"],
    ["graduated", true, "graduated"],
    ["no_camera", false, "no_camera"],
    ["checklist_only", false, "checklist_only"],
  ] as const)("%s with camera=%s gives %s", (requested, camera, expected) => {
    expect(effectiveSupervisionLevel(requested, camera)).toBe(expected);
  });
});

describe("required consents", () => {
  async function activeUser(store: ReturnType<typeof createMemoryStore>, state = "active") {
    await store.saveUser({
      id: "ua",
      email: "a@example.com",
      state: state as "active",
      role: "user",
      locale: "vi",
      lastSeenAt: null,
      activatedEventAt: null,
    });
  }

  it.each(["camera", "email", "bank"])(
    "cannot revoke %s while the account is active",
    async (kind) => {
      const { app, store, events } = setup();
      await activeUser(store);
      await grant(app, kind);
      const res = await revoke(app, kind);
      expect(res.statusCode).toBe(409);
      expect(res.json().error.code).toBe("identity.consent_required");
      expect((await check(app, kind)).json().data.granted).toBe(true);
      expect(events.map((e) => e.type)).toEqual(["consent.granted"]);
    },
  );

  it("can still revoke a required consent while the account is onboarding", async () => {
    const { app, store } = setup();
    await activeUser(store, "onboarding");
    await grant(app, "camera");
    expect((await revoke(app, "camera")).statusCode).toBe(200);
  });

  it.each(["google_sync", "apple_calendar_sync"])(
    "revoking %s stops the feature at once",
    async (kind) => {
      const { app, store, events } = setup();
      await activeUser(store);
      await grant(app, kind);
      expect((await revoke(app, kind)).statusCode).toBe(200);
      expect((await check(app, kind)).json().data).toMatchObject({
        granted: false,
        reason: "revoked",
      });
      expect(events.at(-1)?.type).toBe("consent.revoked");
    },
  );

  it("the superseded vision_frame consent no longer exists", async () => {
    const { app } = setup();
    expect((await grant(app, "vision_frame")).statusCode).toBe(400);
    expect(ConsentKindSchema.options).not.toContain("vision_frame");
    expect(ConsentKindSchema.options).toContain("evidence");
  });

  const ask = (app: App, trigger: string) =>
    app.inject({ method: "POST", url: "/consents/ask", headers: A, payload: { trigger } });

  it("the first evidence upload asks for the evidence consent", async () => {
    const { app } = setup();
    expect((await ask(app, "evidence_upload")).json().data).toEqual({
      kind: "evidence",
      needed: true,
    });
    await grant(app, "evidence", 2);
    expect((await ask(app, "evidence_upload")).json().data).toEqual({
      kind: "evidence",
      needed: false,
    });
  });

  it("raising wake-up to commit asks for the wake_photo consent", async () => {
    const { app } = setup();
    expect((await ask(app, "wake_up_commit")).json().data).toEqual({
      kind: "wake_photo",
      needed: true,
    });
    await grant(app, "wake_photo");
    expect((await ask(app, "wake_up_commit")).json().data.needed).toBe(false);
    expect((await ask(app, "bogus")).statusCode).toBe(400);
  });
});

describe("evidence consent given under the old wording (Q-0038)", () => {
  const old = {
    userId: "ua",
    kind: "evidence" as const,
    textVersion: 1,
    grantedAt: "2025-12-01T00:00:00.000Z",
    revokedAt: null,
  };
  const withOldConsent = async () => {
    const made = setup();
    await made.consentStore.save(old, {
      id: "old",
      userId: old.userId,
      kind: old.kind,
      action: "granted",
      textVersion: old.textVersion,
      at: old.grantedAt,
    });
    return made;
  };

  it("does not allow the feature until the user consents again", async () => {
    const { app } = await withOldConsent();
    expect((await check(app, "evidence")).json().data).toMatchObject({
      granted: false,
      reason: "text_outdated",
      requiredTextVersion: 2,
    });
    expect((await ask(app, "evidence_upload")).json().data.needed).toBe(true);
  });

  const ask = (app: App, trigger: string) =>
    app.inject({ method: "POST", url: "/consents/ask", headers: A, payload: { trigger } });

  it("refuses a grant of the old wording and accepts the new one, with an audit record", async () => {
    const { app, consentStore } = await withOldConsent();
    expect((await grant(app, "evidence", 1)).json().error.code).toBe(
      "identity.consent_text_outdated",
    );
    expect((await grant(app, "evidence", 2)).statusCode).toBe(200);
    expect((await check(app, "evidence")).json().data.granted).toBe(true);
    expect((await consentStore.listAudit("ua")).map((a) => a.textVersion)).toEqual([1, 2]);
  });

  it.each(ConsentKindSchema.options.filter((k) => k !== "evidence"))(
    "keeps a version 1 consent for %s",
    async (kind) => {
      const { app } = setup();
      await grant(app, kind, 1);
      expect((await check(app, kind)).json().data.granted).toBe(true);
    },
  );
});

describe("revoke response", () => {
  it("answers with the contract body, revoked or not", async () => {
    const { app } = setup();
    await grant(app, "google_sync");
    for (const revoked of [true, false]) {
      const body = (await revoke(app, "google_sync")).json();
      expect(ConsentRevokeResponseSchema.parse(body)).toEqual(body);
      expect(body).toEqual({ ok: true, data: { kind: "google_sync", revoked } });
    }
  });
});

describe("wake_photo while wake-up is at commit", () => {
  it("cannot be revoked", async () => {
    const asked: string[] = [];
    const { app, events, consentStore } = setup(undefined, async (userId) => {
      asked.push(userId);
      return "commit";
    });
    await grant(app, "wake_photo");
    const res = await revoke(app, "wake_photo");
    expect(res.statusCode).toBe(409);
    expect(ConsentRevokeResponseSchema.parse(res.json())).toEqual({
      ok: false,
      error: { code: "identity.consent_required" },
    });
    expect((await check(app, "wake_photo")).json().data.granted).toBe(true);
    expect(events.map((e) => e.type)).toEqual(["consent.granted"]);
    expect((await consentStore.listAudit("ua")).map((a) => a.action)).toEqual(["granted"]);
    expect(asked).toEqual(["ua"]);
  });

  it.each(["off", "remind", "track", undefined] as const)(
    "can be revoked when the level is %s",
    async (level) => {
      const { app } = setup(undefined, async () => level);
      await grant(app, "wake_photo");
      expect((await revoke(app, "wake_photo")).json().data).toEqual({
        kind: "wake_photo",
        revoked: true,
      });
    },
  );

  it("keeps the consent when the level cannot be read", async () => {
    const { app, events } = setup(undefined, async () => {
      throw new Error("schedule down");
    });
    await grant(app, "wake_photo");
    const res = await revoke(app, "wake_photo");
    expect(res.statusCode).toBe(503);
    expect(res.json().error.code).toBe("identity.wake_level_unavailable");
    expect((await check(app, "wake_photo")).json().data.granted).toBe(true);
    expect(events.map((e) => e.type)).toEqual(["consent.granted"]);
  });

  it("does not read the level for other kinds or when nothing is granted", async () => {
    let reads = 0;
    const { app } = setup(undefined, async () => {
      reads += 1;
      return "commit";
    });
    expect((await revoke(app, "wake_photo")).json().data.revoked).toBe(false);
    await grant(app, "evidence", 2);
    expect((await revoke(app, "evidence")).statusCode).toBe(200);
    expect(reads).toBe(0);
  });
});
