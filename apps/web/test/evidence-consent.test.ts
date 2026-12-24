import type { FaultEntry } from "@my-wife/contracts";
import { describe, expect, it } from "vitest";
import { emptyDraft, type AnswerDraft, type FileDraft } from "../lib/budget-penalties";
import { createAnswerSender, type AnswerSendState } from "../lib/evidence-consent";
import { grantConsentOutcome } from "../lib/privacy";
import en from "../locales/en.json";
import vi from "../locales/vi.json";

const FAULT = "00000000-0000-4000-8000-000000000001";
const READ = "GET /api/consents";
const GRANT = "POST /api/consents";
const ANSWER = `POST /api/faults/${FAULT}/answer`;
const GENERIC = "budget.penalties.send.error.generic";

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const ok = (data: unknown) => json(200, { ok: true, data });
const refused = (status: number, code: string) =>
  json(status, { ok: false, error: { code, message: code } });

const consent = (textVersion: number, revokedAt: string | null = null) => ({
  kind: "evidence" as const,
  textVersion,
  grantedAt: "2026-11-01T00:00:00.000Z",
  revokedAt,
});

const answered: FaultEntry = {
  id: FAULT,
  type: "tab_away",
  occurredAt: "2026-11-28T02:26:00.000Z",
  signalRef: "s1",
  reasonRef: null,
  weightSnapshot: 1,
  points: 0,
  status: "under_review",
  outcome: null,
  faultDeadline: "2026-11-29T16:59:00.000Z",
  waiver: null,
  systemCause: null,
  block: null,
  weekFirstDay: "2026-11-23",
  reasonText: "Stuck in a meeting",
  evidenceKind: "device_error",
  evidenceCount: 1,
  silentPoints: 1,
};

const file = (dataBase64: string | null = "aGVsbG8="): FileDraft => ({
  id: "f1",
  name: "proof.png",
  mimeType: "image/png",
  dataBase64,
  refusalKey: dataBase64 === null ? "budget.penalties.file.refused_type" : null,
});

const withFile = (): AnswerDraft => ({
  reason: "Stuck in a meeting",
  kind: "device_error",
  files: [file()],
});

type Reply = () => Response | Promise<Response>;

function setup(replies: { read?: Reply; grant?: Reply; answer?: Reply } = {}) {
  const calls: string[] = [];
  const bodies: unknown[] = [];
  const sent: string[] = [];
  const errors: (string | null)[] = [];
  let state: AnswerSendState = { busyId: null, ask: null };
  const doFetch = async (url: string, init?: RequestInit) => {
    const key = `${init?.method ?? "GET"} ${url}`;
    calls.push(key);
    if (init?.body) bodies.push(JSON.parse(String(init.body)));
    if (key === READ) return (replies.read ?? (() => ok({ consents: [] })))();
    if (key === GRANT) return (replies.grant ?? (() => ok({ consent: consent(2) })))();
    return (replies.answer ?? (() => ok({ fault: answered })))();
  };
  const sender = createAnswerSender({
    doFetch,
    onState: (next) => {
      state = next;
    },
    onError: (_id, key) => errors.push(key),
    onSent: async (id) => {
      sent.push(id);
    },
  });
  return { sender, calls, bodies, sent, errors, state: () => state };
}

/** A reply the test releases by hand. */
function gate(response: () => Response) {
  let release = () => {};
  const promise = new Promise<Response>((resolve) => {
    release = () => resolve(response());
  });
  return { reply: () => promise, release: () => release() };
}

describe("the evidence consent at the first upload", () => {
  it("asks before anything is sent: read, wait for the press, grant, then answer", async () => {
    const s = setup();
    await s.sender.send(FAULT, withFile());
    expect(s.calls).toEqual([READ]);
    expect(s.state()).toEqual({ busyId: null, ask: { faultId: FAULT, errorKey: null } });

    await s.sender.allowAndSend();
    expect(s.calls).toEqual([READ, GRANT, ANSWER]);
    expect(s.bodies[0]).toEqual({ kind: "evidence", textVersion: 2 });
    expect(s.bodies[1]).toMatchObject({ reasonText: "Stuck in a meeting" });
    expect(s.sent).toEqual([FAULT]);
    expect(s.state()).toEqual({ busyId: null, ask: null });
  });

  it.each([
    ["never granted", []],
    ["revoked", [consent(2, "2026-11-02T00:00:00.000Z")]],
    ["at version 1", [consent(1)]],
  ])("asks when the consent is %s", async (_name, consents) => {
    const s = setup({ read: () => ok({ consents }) });
    await s.sender.send(FAULT, withFile());
    expect(s.calls).toEqual([READ]);
    expect(s.state().ask?.faultId).toBe(FAULT);
  });

  it("sends at once while the consent is in force", async () => {
    const s = setup({ read: () => ok({ consents: [consent(2)] }) });
    await s.sender.send(FAULT, withFile());
    expect(s.calls).toEqual([READ, ANSWER]);
    expect(s.state()).toEqual({ busyId: null, ask: null });
    expect(s.sent).toEqual([FAULT]);
  });

  it.each([
    ["a reason only", { ...emptyDraft("Late bus"), files: [] }],
    ["no evidence", { reason: "Late bus", kind: null, files: [] }],
  ] as [string, AnswerDraft][])("reads no consent for %s", async (_name, draft) => {
    const s = setup();
    await s.sender.send(FAULT, draft);
    expect(s.calls).toEqual([ANSWER]);
    expect(s.state().ask).toBeNull();
  });

  it("keeps the send rules when only refused files are attached", async () => {
    const s = setup();
    await s.sender.send(FAULT, { ...withFile(), files: [file(null)] });
    expect(s.calls).toEqual([]);
  });

  it("gives one grant and one answer for a double press", async () => {
    const s = setup();
    await Promise.all([s.sender.send(FAULT, withFile()), s.sender.send(FAULT, withFile())]);
    await Promise.all([s.sender.allowAndSend(), s.sender.allowAndSend()]);
    expect(s.calls).toEqual([READ, GRANT, ANSWER]);
  });

  it("sends nothing on Not now and asks again at the next press", async () => {
    const s = setup();
    const draft = withFile();
    await s.sender.send(FAULT, draft);
    s.sender.dismiss();
    expect(s.state().ask).toBeNull();
    expect(s.calls).toEqual([READ]);
    expect(draft).toEqual(withFile());
    await s.sender.send(FAULT, draft);
    expect(s.calls).toEqual([READ, READ]);
    expect(s.state().ask?.faultId).toBe(FAULT);
  });

  it.each([
    ["a network failure", () => Promise.reject(new Error("offline"))],
    ["a 5xx", () => json(500, {})],
    ["a bad body", () => ok({ consents: "none" })],
  ] as [string, Reply][])("sends nothing when the read ends in %s", async (_name, read) => {
    const s = setup({ read });
    await s.sender.send(FAULT, withFile());
    expect(s.calls).toEqual([READ]);
    expect(s.errors.at(-1)).toBe(GENERIC);
    expect(s.state()).toEqual({ busyId: null, ask: null });
  });

  it.each([
    [() => json(500, {}), "budget.penalties.consent.error"],
    [() => refused(409, "identity.consent_text_outdated"), "budget.penalties.consent.outdated"],
  ] as [Reply, string][])("keeps the panel when the grant fails", async (grant, errorKey) => {
    const s = setup({ grant });
    await s.sender.send(FAULT, withFile());
    await s.sender.allowAndSend();
    expect(s.calls).toEqual([READ, GRANT]);
    expect(s.state()).toEqual({ busyId: null, ask: { faultId: FAULT, errorKey } });
  });

  it("shows the panel again when the server still asks for the consent", async () => {
    const s = setup({
      read: () => ok({ consents: [consent(2)] }),
      answer: () => refused(422, "rules.evidence_consent_required"),
    });
    await s.sender.send(FAULT, withFile());
    expect(s.state().ask).toEqual({ faultId: FAULT, errorKey: null });
    expect(s.errors.filter(Boolean)).toEqual([]);
    expect(s.sent).toEqual([]);
  });

  it("closes the panel and shows the refusal when the answer fails after the grant", async () => {
    const s = setup({ answer: () => refused(422, "rules.fault_final") });
    await s.sender.send(FAULT, withFile());
    await s.sender.allowAndSend();
    expect(s.state()).toEqual({ busyId: null, ask: null });
    expect(s.errors.at(-1)).toBe("budget.penalties.send.error.fault_final");
  });

  it("sends nothing when the draft changes while the consent is read", async () => {
    const read = gate(() => ok({ consents: [consent(2)] }));
    const s = setup({ read: read.reply });
    const pending = s.sender.send(FAULT, withFile());
    s.sender.dismiss();
    read.release();
    await pending;
    expect(s.calls).toEqual([READ]);
    expect(s.state()).toEqual({ busyId: null, ask: null });
  });

  it("sends no answer when the panel closes while the grant is in flight", async () => {
    const grant = gate(() => ok({ consent: consent(2) }));
    const s = setup({ grant: grant.reply });
    await s.sender.send(FAULT, withFile());
    const pending = s.sender.allowAndSend();
    s.sender.dismiss();
    grant.release();
    await pending;
    expect(s.calls).toEqual([READ, GRANT]);
    expect(s.state()).toEqual({ busyId: null, ask: null });
  });
});

describe("grantConsentOutcome", () => {
  const run = (reply: Reply) => grantConsentOutcome("evidence", async () => reply());

  it("tells a grant, an outdated text and a failure apart", async () => {
    expect(await run(() => ok({ consent: consent(2) }))).toBe("granted");
    expect(await run(() => refused(409, "identity.consent_text_outdated"))).toBe("outdated");
    expect(await run(() => json(500, {}))).toBe("error");
    expect(await run(() => ok({}))).toBe("error");
    expect(await run(() => Promise.reject(new Error("offline")))).toBe("error");
  });
});

describe("consent panel wording", () => {
  it("has the four keys in both languages", () => {
    for (const messages of [en, vi]) {
      for (const key of ["accept", "later", "error", "outdated"]) {
        expect(messages).toHaveProperty([`budget.penalties.consent.${key}`]);
      }
    }
    expect(en["budget.penalties.consent.accept"]).toBe("Allow and send");
    expect(en["budget.penalties.consent.later"]).toBe("Not now");
    expect(vi["budget.penalties.consent.accept"]).toBe("Cho phép và gửi");
    expect(vi["budget.penalties.consent.later"]).toBe("Để sau");
  });
});
