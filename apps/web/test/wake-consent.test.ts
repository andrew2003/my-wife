import type { RoutineView } from "@my-wife/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi as vitest } from "vitest";
import { RoutinesView } from "../components/routines-view";
import en from "../locales/en.json";
import vi from "../locales/vi.json";
import {
  changeLevel,
  editDraftOf,
  IDLE_UI,
  updateRoutine,
  type EditDraft,
  type RoutinesUi,
} from "../lib/routines";
import { createWakeCommit, createWakeEdit } from "../lib/wake-consent";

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
  inForce: {
    time: "06:30",
    dueTime: "06:30",
    method: "photo_challenge",
    graceMinutes: 15,
    faultWeight: 1,
  },
  heldChanges: [],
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

  it("keeps the confirmation and names an unjudged method", async () => {
    const t = setup({
      read: () => ok({ consents: [consent()] }),
      raise: () => refused(400, "schedule.method_not_allowed"),
    });
    await t.flow.open(wake);
    await t.flow.commit(wake);
    expect(t.ui()).toMatchObject({
      confirmId: "wake",
      errorId: "wake",
      errorKey: "routines.error.method_not_allowed",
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

const PUT = "PUT /api/routines/wake";
const DELETE = "DELETE /api/routines/wake";
const WAKE_NAME = "Wake up";

const button = routine({
  level: "commit",
  commit: { method: "button", graceMinutes: 15, faultWeight: 1 },
});
const photoDraft = (over: Partial<EditDraft> = {}): EditDraft => ({
  ...editDraftOf(button, WAKE_NAME),
  method: "photo_challenge",
  ...over,
});
/** The answer of a save; the contract wants all seven days. */
const week: RoutineView["week"] = [23, 24, 25, 26, 27, 28, 29].map((day) => ({
  date: `2026-11-${day}`,
  mark: "none",
}));
const saved = () => ok({ routine: routine({ level: "commit", week }) });
const required = () => refused(409, "schedule.wake_photo_consent_required");

function setupEdit(replies: { grant?: Reply; put?: Reply[]; remove?: Reply } = {}) {
  const calls: string[] = [];
  const bodies: unknown[] = [];
  let ui: RoutinesUi = IDLE_UI;
  let reloads = 0;
  let time = 0;
  const puts = [...(replies.put ?? [required, saved])];
  const doFetch = async (url: string, init?: RequestInit) => {
    const key = `${init?.method ?? "GET"} ${url}`;
    calls.push(key);
    if (init?.body) bodies.push(JSON.parse(String(init.body)));
    if (key === GRANT) return (replies.grant ?? (() => ok({ consent: consent() })))();
    if (key.startsWith("DELETE")) {
      return (replies.remove ?? (() => ok({ deleted: false, pendingChange: null })))();
    }
    return (puts.length > 1 ? puts.shift()! : puts[0]!)();
  };
  const flow = createWakeEdit({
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
  const done = (draft = photoDraft(), of: RoutineView = button) => flow.done(of, WAKE_NAME, draft);
  /** Opens the panel, saves into the refusal and lets the step settle. */
  const ask = async () => {
    flow.toggle(button, WAKE_NAME);
    await done();
    wait(1000);
  };
  return { flow, calls, bodies, wait, done, ask, ui: () => ui, reloads: () => reloads };
}

describe("Done of the edit panel when a committed wake-up switches to the photo method", () => {
  it("asks for the consent instead of the save error", async () => {
    const t = setupEdit();
    await t.ask();
    expect(t.ui()).toMatchObject({
      editId: "wake",
      editConsent: { errorKey: null },
      consent: null,
      errorId: null,
      busy: false,
    });
    expect(t.calls).toEqual([PUT]);
    expect(t.reloads()).toBe(0);
  });

  it("grants only on Allow, then a second Done saves every edited field", async () => {
    const t = setupEdit();
    const draft = photoDraft({ time: "06:00", grace: "20" });
    t.flow.toggle(button, WAKE_NAME);
    await t.done(draft);
    t.wait(1000);
    await t.flow.allow();
    expect(t.calls).toEqual([PUT, GRANT]);
    expect(t.bodies[1]).toEqual({ kind: "wake_photo", textVersion: 1 });
    expect(t.ui()).toMatchObject({ editId: "wake", editConsent: null, busy: false });
    t.wait(1000);
    await t.done(draft);
    expect(t.calls).toEqual([PUT, GRANT, PUT]);
    expect(t.bodies[2]).toEqual({
      time: "06:00",
      commit: { method: "photo_challenge", graceMinutes: 20 },
    });
    expect(t.ui()).toMatchObject({ editId: null, editDraft: null, editConsent: null });
    expect(t.reloads()).toBe(1);
  });

  it("leaves only the consent step on Cancel, keeping the panel and the draft", async () => {
    const t = setupEdit();
    await t.ask();
    const draft = t.ui().editDraft;
    t.flow.cancel();
    await t.flow.allow();
    expect(t.ui()).toMatchObject({ editId: "wake", editConsent: null, errorId: null });
    expect(t.ui().editDraft).toBe(draft);
    expect(t.calls).toEqual([PUT]);
  });

  it.each([
    [
      "an outdated text",
      () => refused(409, "identity.consent_text_outdated"),
      "onboarding.connect.error.identity.consent_text_outdated",
    ],
    ["a failure", () => json(500, {}), "routines.error.save"],
  ])("stays on the step after %s, with Allow still usable", async (_name, grant, errorKey) => {
    const t = setupEdit({ grant });
    await t.ask();
    await t.flow.allow();
    expect(t.ui()).toMatchObject({ editConsent: { errorKey }, errorId: null, busy: false });
    await t.flow.allow();
    expect(t.calls).toEqual([PUT, GRANT, GRANT]);
  });

  it("shows the step again when the second Done is refused too", async () => {
    const t = setupEdit({ put: [required] });
    await t.ask();
    await t.flow.allow();
    t.wait(1000);
    await t.done();
    expect(t.ui()).toMatchObject({ editConsent: { errorKey: null }, errorId: null });
  });

  it("names an unjudged method, and a later bad input gets the plain save error", async () => {
    const t = setupEdit({ put: [() => refused(400, "schedule.method_not_allowed")] });
    await t.ask();
    expect(t.ui()).toMatchObject({
      editId: "wake",
      editConsent: null,
      errorId: "wake",
      errorKey: "routines.error.method_not_allowed",
      busy: false,
    });
    await t.done(photoDraft({ grace: "x" }));
    expect(t.ui()).toMatchObject({ errorId: "wake", errorKey: null });
  });

  it.each([
    ["503", () => refused(503, "schedule.consent_unavailable")],
    ["another 409", () => refused(409, "schedule.level_conflict")],
    ["500", () => json(500, {})],
    ["a network failure", () => Promise.reject(new TypeError("offline"))],
  ])("keeps the save error for %s", async (_name, put) => {
    const t = setupEdit({ put: [put] });
    await t.ask();
    expect(t.ui()).toMatchObject({ editId: "wake", errorId: "wake", busy: false });
    expect(t.ui().editConsent).toBeNull();
  });

  it.each([
    ["another routine", routine({ id: "sleep", kind: "sleep", commit: button.commit })],
    ["another method", routine({ level: "commit" })],
  ])("saves %s without a consent request", async (_name, other) => {
    const t = setupEdit({ put: [saved] });
    t.flow.toggle(other, WAKE_NAME);
    const method = other.id === "wake" ? "button" : "photo_challenge";
    await t.done(photoDraft({ method }), other);
    expect(t.calls).toEqual([`PUT /api/routines/${other.id}`]);
    expect(t.ui()).toMatchObject({ editId: null, editConsent: null, errorId: null });
  });

  it("closes without a request when nothing changed, and refuses bad input", async () => {
    const t = setupEdit();
    t.flow.toggle(button, WAKE_NAME);
    await t.done(photoDraft({ grace: "x" }));
    expect(t.ui()).toMatchObject({ editId: "wake", errorId: "wake" });
    await t.done(editDraftOf(button, WAKE_NAME));
    expect(t.ui()).toMatchObject({ editId: null, errorId: null });
    expect(t.calls).toEqual([]);
  });

  it("tells the consent refusal of the save apart", async () => {
    const answer = (res: Response) => updateRoutine("wake", {}, (async () => res) as never);
    expect(await answer(saved())).toBe("changed");
    expect(await answer(required())).toBe("consent_required");
    expect(await answer(refused(503, "schedule.consent_unavailable"))).toBe("failed");
  });
});

describe("leaving the consent step of the edit panel", () => {
  it("clears it when the method moves away from photo, and not on other edits", async () => {
    const t = setupEdit();
    await t.ask();
    t.flow.change({ time: "06:00" });
    expect(t.ui().editConsent).not.toBeNull();
    t.flow.change({ method: "button" });
    expect(t.ui().editConsent).toBeNull();
    await t.flow.allow();
    expect(t.calls).toEqual([PUT]);
  });

  it("clears it when the panel closes or another routine is edited", async () => {
    const t = setupEdit({ put: [required] });
    await t.ask();
    t.flow.toggle(button, WAKE_NAME);
    expect(t.ui()).toMatchObject({ editId: null, editDraft: null, editConsent: null });
    await t.ask();
    t.flow.toggle(routine({ id: "sleep", kind: "sleep" }), "Sleep");
    expect(t.ui()).toMatchObject({ editId: "sleep", editConsent: null });
  });

  it.each([
    ["closing the panel", "close"],
    ["editing another routine", "other"],
    ["changing the method", "method"],
  ] as const)("shows no step for a refusal that arrives after %s", async (_name, how) => {
    const put = held(required);
    const t = setupEdit({ put: [put.reply] });
    t.flow.toggle(button, WAKE_NAME);
    const saving = t.done();
    if (how === "method") t.flow.change({ method: "button" });
    else t.flow.toggle(how === "close" ? button : routine({ id: "sleep" }), "x");
    const editId = t.ui().editId;
    put.release();
    await saving;
    expect(t.ui()).toMatchObject({ editId, editConsent: null, busy: false });
  });

  it("does not close another routine's panel when a late save succeeds", async () => {
    const put = held(saved);
    const t = setupEdit({ put: [put.reply] });
    t.flow.toggle(button, WAKE_NAME);
    const saving = t.done();
    t.flow.toggle(routine({ id: "sleep", kind: "sleep" }), "Sleep");
    put.release();
    await saving;
    expect(t.ui()).toMatchObject({ editId: "sleep", editDraft: { name: "Sleep" } });
    expect(t.reloads()).toBe(1);
  });

  it.each([
    ["closing the panel", button, null],
    ["editing another routine", routine({ id: "sleep", kind: "sleep" }), "sleep"],
  ])("does not reopen the step when a grant answers after %s", async (_name, next, editId) => {
    const grant = held(() => ok({ consent: consent() }));
    const t = setupEdit({ grant: grant.reply });
    await t.ask();
    const allowing = t.flow.allow();
    t.flow.toggle(next, "x");
    grant.release();
    await allowing;
    expect(t.ui()).toMatchObject({ editId, editConsent: null, busy: false });
  });
});

describe("double presses in the edit panel", () => {
  it("sends one save on a double press on Done", async () => {
    const put = held(saved);
    const t = setupEdit({ put: [put.reply] });
    t.flow.toggle(button, WAKE_NAME);
    const first = t.done();
    const second = t.done();
    put.release();
    await Promise.all([first, second]);
    expect(t.calls).toEqual([PUT]);
  });

  it("does not grant from the second half of a double press on Done", async () => {
    const t = setupEdit();
    t.flow.toggle(button, WAKE_NAME);
    await t.done();
    for (const gap of [0, 150, 500]) {
      t.wait(gap);
      await t.flow.allow();
    }
    expect(t.calls).toEqual([PUT]);
    t.wait(100);
    await t.flow.allow();
    expect(t.calls).toEqual([PUT, GRANT]);
  });

  it("gives one grant on a double press on Allow", async () => {
    const grant = held(() => ok({ consent: consent() }));
    const t = setupEdit({ grant: grant.reply });
    await t.ask();
    const first = t.flow.allow();
    const second = t.flow.allow();
    grant.release();
    await Promise.all([first, second]);
    expect(t.calls).toEqual([PUT, GRANT]);
  });

  it("ignores Done and Delete for the settle time counted from the grant answer", async () => {
    const grant = held(() => ok({ consent: consent() }));
    const t = setupEdit({ grant: grant.reply });
    await t.ask();
    const allowing = t.flow.allow();
    t.wait(5000);
    grant.release();
    await allowing;
    t.wait(699);
    await t.done();
    await t.flow.remove("wake");
    expect(t.calls).toEqual([PUT, GRANT]);
    expect(t.ui()).toMatchObject({ editId: "wake", errorId: null });
    t.wait(1);
    await t.done();
    expect(t.calls).toEqual([PUT, GRANT, PUT]);
  });

  it("ignores Delete for the settle time after Cancel", async () => {
    const t = setupEdit();
    await t.ask();
    t.flow.cancel();
    t.wait(699);
    await t.flow.remove("wake");
    expect(t.calls).toEqual([PUT]);
    t.wait(1);
    await t.flow.remove("wake");
    expect(t.calls).toEqual([PUT, DELETE]);
    expect(t.ui()).toMatchObject({ editId: null, editDraft: null, editConsent: null });
    expect(t.reloads()).toBe(1);
  });

  it("keeps the panel and shows the error when the delete fails", async () => {
    const t = setupEdit({ remove: () => json(500, {}) });
    t.flow.toggle(button, WAKE_NAME);
    await t.flow.remove("wake");
    expect(t.ui()).toMatchObject({ editId: "wake", errorId: "wake", busy: false });
  });
});

describe.each([
  ["en", en],
  ["vi", vi],
] as const)("edit panel markup (%s)", (locale, catalog) => {
  const noop = () => {};
  const actions = new Proxy({}, { get: () => noop });
  const panel = (ui: Partial<RoutinesUi>) =>
    renderToStaticMarkup(
      createElement(
        RoutinesView as never,
        {
          locale,
          status: "ready",
          data: {
            timeZone: "Asia/Ho_Chi_Minh",
            routines: [button],
            wake: null,
            weekFaults: [],
            allFaults: [],
          },
          ui: { ...IDLE_UI, editId: "wake", editDraft: photoDraft(), ...ui },
          actions,
        } as never,
      ),
    );
  const done = `>${catalog["routines.done"]}</button>`;
  const remove = `>${catalog["routines.delete"]}</button>`;

  it("is today's panel without a consent question", () => {
    const html = panel({});
    expect(html).toContain(done);
    expect(html).toContain(remove);
    expect(html).not.toContain(catalog["privacy.consent.wake_photo"]);
  });

  it("asks between the fields and Allow and Cancel", () => {
    const html = panel({ editConsent: { errorKey: null } });
    const group = /<div role="group" aria-labelledby="([^"]+)" tabindex="-1"/.exec(html);
    expect(group).not.toBeNull();
    expect(html).toContain(`<p id="${group?.[1]}" class="routine-note">`);
    expect(html).toContain(catalog["privacy.consent.wake_photo.help"].replaceAll("'", "&#x27;"));
    expect(html.indexOf(catalog["routines.field.weight"])).toBeLessThan(group!.index);
    expect(html).toContain(
      `>${catalog["privacy.consent.grant"]}</button><button type="button" class="routines-button routines-button-line">${catalog["routines.confirm.cancel"]}</button>`,
    );
    expect(html).not.toContain(done);
    expect(html).not.toContain(remove);
    expect(html).not.toContain('role="alert"');
  });

  it("shows a failed grant as an alert in the step", () => {
    const html = panel({ editConsent: { errorKey: "routines.error.save" } });
    expect(html).toContain(
      `<p class="routines-error" role="alert">${catalog["routines.error.save"]}</p>`,
    );
  });

  it("does not ask while the draft has another method", () => {
    const html = panel({
      editDraft: photoDraft({ method: "button" }),
      editConsent: { errorKey: null },
    });
    expect(html).not.toContain(catalog["privacy.consent.wake_photo"]);
    expect(html).toContain(done);
  });
});
