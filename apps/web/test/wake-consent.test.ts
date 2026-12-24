import type { RoutineView } from "@my-wife/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi as vitest } from "vitest";
import { RoutinesView } from "../components/routines-view";
import en from "../locales/en.json";
import vi from "../locales/vi.json";
import { changeLevel, IDLE_UI, type RoutinesUi } from "../lib/routines";
import { createWakeCommit } from "../lib/wake-consent";

/** No `wake_photo` text older than version 1 can exist, so a test rewords it. */
const texts = vitest.hoisted(() => ({ version: 1 }));
vitest.mock("../lib/privacy", async (load) => {
  const real = await load<typeof import("../lib/privacy")>();
  return { ...real, consentTextVersion: () => texts.version };
});

const READ = "GET /api/consents";
const GRANT = "POST /api/consents";
const RAISE = "POST /api/routines/level-changes";

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const ok = (data: unknown) => json(200, { ok: true, data });
const refused = (status: number, code: string) =>
  json(status, { ok: false, error: { code, message: code } });

const consent = (textVersion = 1, revokedAt: string | null = null, kind = "wake_photo") => ({
  kind,
  textVersion,
  grantedAt: "2026-11-01T00:00:00.000Z",
  revokedAt,
});
const raised = () =>
  ok({
    change: {
      routineId: "wake",
      from: "remind",
      to: "commit",
      effectiveFrom: "2026-11-28T00:00:00.000Z",
    },
  });

const routine = (over: Partial<RoutineView> = {}): RoutineView => ({
  id: "wake",
  kind: "wake",
  name: null,
  time: "06:30",
  leadMinutes: 0,
  level: "remind",
  commit: { method: "photo_challenge", graceMinutes: 15, faultWeight: 1 },
  pendingChange: null,
  week: [{ date: "2026-11-23", mark: "none" }],
  streak: 0,
  ...over,
});
const wake = routine();

type Reply = () => Response | Promise<Response>;

function setup(replies: { read?: Reply; grant?: Reply; raise?: Reply } = {}) {
  const calls: string[] = [];
  const bodies: unknown[] = [];
  let ui: RoutinesUi = IDLE_UI;
  let reloads = 0;
  let time = 0;
  const doFetch = async (url: string, init?: RequestInit) => {
    const key = `${init?.method ?? "GET"} ${url}`;
    calls.push(key);
    if (init?.body) bodies.push(JSON.parse(String(init.body)));
    if (key === READ) return (replies.read ?? (() => ok({ consents: [] })))();
    if (key === GRANT) return (replies.grant ?? (() => ok({ consent: consent() })))();
    return (replies.raise ?? raised)();
  };
  const flow = createWakeCommit({
    doFetch,
    now: () => time,
    patch: (next) => {
      ui = { ...ui, ...next };
    },
    reload: async () => {
      reloads += 1;
    },
  });
  const wait = (ms: number) => {
    time += ms;
  };
  return { flow, calls, bodies, wait, ui: () => ui, reloads: () => reloads };
}

/** A reply that stays open until `release` is called. */
function held(reply: Reply) {
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { reply: () => gate.then(reply), release: () => release() };
}

describe("opening the Commit panel of wake-up with a photo", () => {
  it("opens today's panel when the consent is in force", async () => {
    const t = setup({ read: () => ok({ consents: [consent()] }) });
    await t.flow.open(wake);
    expect(t.ui()).toMatchObject({ confirmId: "wake", consent: null });
    expect(t.calls).toEqual([READ]);
  });

  it.each([
    ["missing", []],
    ["revoked", [consent(1, "2026-11-02T00:00:00.000Z")]],
    ["given for another kind", [consent(1, null, "camera")]],
  ])("asks when the consent is %s", async (_name, consents) => {
    const t = setup({ read: () => ok({ consents }) });
    await t.flow.open(wake);
    expect(t.ui()).toMatchObject({ confirmId: "wake", consent: { errorKey: null } });
    expect(t.calls).toEqual([READ]);
  });

  it("asks when the consent was given to an older text", async () => {
    texts.version = 2;
    try {
      const t = setup({ read: () => ok({ consents: [consent(1)] }) });
      await t.flow.open(wake);
      expect(t.ui()).toMatchObject({ confirmId: "wake", consent: { errorKey: null } });
    } finally {
      texts.version = 1;
    }
  });

  it("opens today's panel when the read fails, leaving the server to decide", async () => {
    const t = setup({ read: () => json(502, {}) });
    await t.flow.open(wake);
    expect(t.ui()).toMatchObject({ confirmId: "wake", consent: null });
  });

  it.each([
    ["wake-up with the button", routine({ commit: { ...wake.commit, method: "button" } })],
    ["another routine", routine({ id: "sleep", kind: "sleep" })],
  ])("reads no consent for %s", async (_name, other) => {
    const t = setup();
    await t.flow.open(other);
    expect(t.ui()).toMatchObject({ confirmId: other.id, consent: null });
    expect(t.calls).toEqual([]);
  });

  it("does not open later when closed while the read is in flight", async () => {
    const read = held(() => ok({ consents: [] }));
    const t = setup({ read: read.reply });
    const opening = t.flow.open(wake);
    t.flow.dismiss();
    read.release();
    await opening;
    expect(t.ui()).toMatchObject({ confirmId: null, consent: null });
  });

  it("does not replace a panel opened while the read is in flight", async () => {
    const read = held(() => ok({ consents: [] }));
    const t = setup({ read: read.reply });
    const opening = t.flow.open(wake);
    await t.flow.open(routine({ id: "sleep", kind: "sleep" }));
    read.release();
    await opening;
    expect(t.ui()).toMatchObject({ confirmId: "sleep", consent: null });
  });

  it("reads once when Commit is pressed twice", async () => {
    const t = setup();
    await Promise.all([t.flow.open(wake), t.flow.open(wake)]);
    await t.flow.open(wake);
    expect(t.calls).toEqual([READ]);
  });
});

describe("Allow", () => {
  it("grants only, then Commit posts the level change", async () => {
    const t = setup();
    await t.flow.open(wake);
    await t.flow.allow();
    expect(t.ui()).toMatchObject({ confirmId: "wake", consent: null, busy: false });
    expect(t.calls).toEqual([READ, GRANT]);
    expect(t.bodies).toEqual([{ kind: "wake_photo", textVersion: 1 }]);
    t.wait(1000);
    await t.flow.commit(wake);
    expect(t.calls).toEqual([READ, GRANT, RAISE]);
    expect(t.bodies[1]).toEqual({ routineId: "wake", from: "remind", to: "commit" });
    expect(t.ui()).toMatchObject({ confirmId: null, consent: null, busy: false, errorId: null });
    expect(t.reloads()).toBe(1);
  });

  // "Commit" can land under the pointer once the consent lines are gone.
  it("ignores a Commit press that belongs to the double press on Allow", async () => {
    const t = setup();
    await t.flow.open(wake);
    await t.flow.allow();
    for (const gap of [0, 60, 150, 250]) {
      t.wait(gap);
      await t.flow.commit(wake);
    }
    expect(t.calls).toEqual([READ, GRANT]);
    expect(t.ui()).toMatchObject({ confirmId: "wake", consent: null, busy: false, errorId: null });
    t.wait(300);
    await t.flow.commit(wake);
    expect(t.calls).toEqual([READ, GRANT, RAISE]);
  });

  it("counts the wait from the answer to the grant, not from the press", async () => {
    const grant = held(() => ok({ consent: consent() }));
    const t = setup({ grant: grant.reply });
    await t.flow.open(wake);
    const allowing = t.flow.allow();
    t.wait(5000);
    grant.release();
    await allowing;
    await t.flow.commit(wake);
    expect(t.calls).toEqual([READ, GRANT]);
  });

  it.each([
    [
      "an outdated text",
      () => refused(409, "identity.consent_text_outdated"),
      "onboarding.connect.error.identity.consent_text_outdated",
    ],
    ["a failure", () => json(500, {}), "routines.error.save"],
  ])("stays on the consent step after %s", async (_name, grant, errorKey) => {
    const t = setup({ grant });
    await t.flow.open(wake);
    await t.flow.allow();
    expect(t.ui()).toMatchObject({ confirmId: "wake", consent: { errorKey }, busy: false });
    expect(t.calls).toEqual([READ, GRANT]);
  });

  it("gives one grant and no level change on a double press", async () => {
    const grant = held(() => ok({ consent: consent() }));
    const t = setup({ grant: grant.reply });
    await t.flow.open(wake);
    const first = t.flow.allow();
    expect(t.ui().busy).toBe(true);
    const second = t.flow.allow();
    grant.release();
    await Promise.all([first, second]);
    expect(t.calls).toEqual([READ, GRANT]);
  });

  it("does not reopen a panel closed during the grant", async () => {
    const grant = held(() => ok({ consent: consent() }));
    const t = setup({ grant: grant.reply });
    await t.flow.open(wake);
    const allowing = t.flow.allow();
    t.flow.dismiss();
    grant.release();
    await allowing;
    expect(t.ui()).toMatchObject({ confirmId: null, consent: null, busy: false });
  });

  it("posts nothing on Cancel", async () => {
    const t = setup();
    await t.flow.open(wake);
    t.flow.dismiss();
    await t.flow.allow();
    expect(t.ui()).toMatchObject({ confirmId: null, consent: null });
    expect(t.calls).toEqual([READ]);
  });
});

describe("Commit", () => {
  it("shows the consent step again when the server says it is required", async () => {
    const t = setup({
      read: () => ok({ consents: [consent()] }),
      raise: () => refused(409, "schedule.wake_photo_consent_required"),
    });
    await t.flow.open(wake);
    await t.flow.commit(wake);
    expect(t.ui()).toMatchObject({
      confirmId: "wake",
      consent: { errorKey: null },
      errorId: null,
      busy: false,
    });
    expect(t.reloads()).toBe(0);
  });

  it.each([
    ["another refusal", () => refused(503, "schedule.consent_unavailable")],
    ["a failure", () => json(500, {})],
  ])("keeps the save error for %s", async (_name, raise) => {
    const t = setup({ read: () => ok({ consents: [consent()] }), raise });
    await t.flow.open(wake);
    await t.flow.commit(wake);
    expect(t.ui()).toMatchObject({
      confirmId: "wake",
      consent: null,
      errorId: "wake",
      busy: false,
    });
  });

  it("sends one level change on a double press", async () => {
    const raise = held(raised);
    const t = setup({ read: () => ok({ consents: [consent()] }), raise: raise.reply });
    await t.flow.open(wake);
    const first = t.flow.commit(wake);
    const second = t.flow.commit(wake);
    raise.release();
    await Promise.all([first, second]);
    expect(t.calls).toEqual([READ, RAISE]);
  });

  it("tells the consent refusal apart by its code", async () => {
    const answer = (res: Response) =>
      changeLevel("wake", "remind", "commit", (async () => res) as never);
    expect(await answer(raised())).toBe("changed");
    expect(await answer(refused(409, "schedule.wake_photo_consent_required"))).toBe(
      "consent_required",
    );
    expect(await answer(refused(409, "schedule.level_conflict"))).toBe("failed");
    expect(await answer(json(409, {}))).toBe("failed");
  });
});

describe.each([
  ["en", en],
  ["vi", vi],
] as const)("confirm panel markup (%s)", (locale, catalog) => {
  const noop = () => {};
  const actions = new Proxy({}, { get: () => noop });
  const panel = (ui: Partial<RoutinesUi>, over: RoutineView = wake) =>
    renderToStaticMarkup(
      createElement(
        RoutinesView as never,
        {
          locale,
          status: "ready",
          data: {
            timeZone: "Asia/Ho_Chi_Minh",
            routines: [over],
            wake: null,
            weekFaults: [],
            allFaults: [],
          },
          ui: { ...IDLE_UI, confirmId: over.id, ...ui },
          actions,
        } as never,
      ),
    );

  it("asks inside the panel with Allow and Cancel and no Commit button", () => {
    const html = panel({ consent: { errorKey: null } });
    const group = /<div role="group" aria-labelledby="([^"]+)" tabindex="-1"/.exec(html);
    expect(group).not.toBeNull();
    expect(html).toContain(`<p id="${group?.[1]}" class="routine-note">`);
    expect(html).toContain(catalog["privacy.consent.wake_photo"]);
    expect(html).toContain(catalog["privacy.consent.wake_photo.help"].replaceAll("'", "&#x27;"));
    expect(html).toContain(catalog["routines.legend.commit"]);
    expect(html).toContain(
      `>${catalog["privacy.consent.grant"]}</button><button type="button" class="routines-button routines-button-line">${catalog["routines.confirm.cancel"]}</button>`,
    );
    expect(html).not.toContain(`>${catalog["routines.confirm.accept"]}</button><button`);
    expect(html).not.toContain('role="alert"');
  });

  it("shows a failed grant as an alert", () => {
    const html = panel({ consent: { errorKey: "routines.error.save" } });
    expect(html).toContain(
      `<p class="routines-error" role="alert">${catalog["routines.error.save"]}</p>`,
    );
  });

  it("is today's panel once the consent is in force", () => {
    const html = panel({ consent: null });
    expect(html).not.toContain(catalog["privacy.consent.wake_photo"]);
    expect(html).toContain(`>${catalog["routines.confirm.accept"]}</button><button`);
  });

  it("does not ask for wake-up with another method", () => {
    const button = routine({ commit: { ...wake.commit, method: "button" } });
    const html = panel({ consent: { errorKey: null } }, button);
    expect(html).not.toContain(catalog["privacy.consent.wake_photo"]);
  });
});
