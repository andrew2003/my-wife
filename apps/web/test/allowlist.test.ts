import { describe, expect, it, vi as mock } from "vitest";
import {
  addAddress,
  afterWrite,
  beginWrite,
  chipState,
  initialAllowlistState,
  loadAllowlist,
  removeAddress,
  sortEntries,
  type AllowlistEntry,
  type AllowlistState,
} from "../lib/allowlist";

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const refusal = (status: number, code: string) => () =>
  json(status, { ok: false, error: { code } });

const entry = (email: string, over: Partial<AllowlistEntry> = {}): AllowlistEntry => ({
  email,
  addedAt: "2026-11-20T03:00:00.000Z",
  signedIn: false,
  state: null,
  ...over,
});
const listed = (entries: AllowlistEntry[]) => () => json(200, { ok: true, data: { entries } });

const ready = (over: Partial<AllowlistState> = {}): AllowlistState => ({
  ...initialAllowlistState,
  status: "ready",
  entries: [entry("a@example.test")],
  draft: " New@Example.test ",
  ...over,
});

describe("allowlist order and chips", () => {
  it("orders newest first, then by email", () => {
    const sorted = sortEntries([
      entry("b@example.test"),
      entry("z@example.test", { addedAt: "2026-11-21T00:00:00.000Z" }),
      entry("a@example.test"),
    ]);
    expect(sorted.map((e) => e.email)).toEqual([
      "z@example.test",
      "a@example.test",
      "b@example.test",
    ]);
  });
  it.each([
    [null, "none"],
    ["allowed", "onboarding"],
    ["onboarding", "onboarding"],
    ["active", "active"],
    ["suspended", "suspended"],
    ["closing", "closed"],
    ["closed", "closed"],
  ] as const)("maps account state %s to chip %s", (state, chip) => {
    expect(chipState(state)).toBe(chip);
  });
});

describe("loading the allowlist", () => {
  it("reads the list route and sorts it", async () => {
    const f = mock.fn(async (_u: string) =>
      listed([
        entry("a@example.test"),
        entry("b@example.test", { addedAt: "2026-12-01T00:00:00.000Z" }),
      ])(),
    );
    const res = await loadAllowlist(f);
    expect(f.mock.calls.map(([u]) => u)).toEqual(["/api/admin/allowlist"]);
    expect(res.status).toBe("ready");
    if (res.status === "ready") expect(res.entries[0]?.email).toBe("b@example.test");
  });
  it.each([
    [refusal(403, "gateway.forbidden"), "forbidden"],
    [refusal(401, "gateway.fresh_session_required"), "stale"],
    [refusal(401, "gateway.unauthorized"), "error"],
    [refusal(500, "identity.boom"), "error"],
    [() => json(200, { ok: true, data: { entries: [{ email: "x" }] } }), "error"],
    [() => new Response("<html>", { status: 502 }), "error"],
  ])("maps a refused load", async (answer, status) => {
    expect((await loadAllowlist(async () => answer())).status).toBe(status);
  });
  it("reports an error when the network fails", async () => {
    expect((await loadAllowlist(async () => Promise.reject(new Error("offline")))).status).toBe(
      "error",
    );
  });
});

describe("adding an address", () => {
  it("trims the address before sending it", async () => {
    const f = mock.fn(async (_u: string, _i?: RequestInit) =>
      json(201, { ok: true, data: { entry: entry("new@example.test") } }),
    );
    const res = await addAddress("  new@example.test ", f);
    const [url, init] = f.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/admin/allowlist");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual({ email: "new@example.test" });
    expect(res.outcome).toBe("added");
  });
  it.each(["", "   ", "not-an-address", "a@b"])("makes no call for %j", async (value) => {
    const f = mock.fn(async () => json(201, {}));
    expect(await addAddress(value, f)).toEqual({ outcome: "refused", alert: "invalid_email" });
    expect(f).not.toHaveBeenCalled();
  });
  it("tells an already listed address apart", async () => {
    const res = await addAddress("a@example.test", async () =>
      json(200, { ok: true, data: { entry: entry("a@example.test") } }),
    );
    expect(res.outcome).toBe("listed");
  });
  it.each([
    [400, "identity.invalid_email", { outcome: "refused", alert: "invalid_email" }],
    [403, "identity.user_limit_reached", { outcome: "refused", alert: "user_limit_reached" }],
    [403, "gateway.forbidden", { outcome: "forbidden" }],
    [401, "gateway.fresh_session_required", { outcome: "stale" }],
    [500, "identity.boom", { outcome: "refused", alert: "failed" }],
  ])("reads the refusal %i %s", async (status, code, expected) => {
    expect(await addAddress("a@example.test", async () => refusal(status, code)())).toEqual(
      expected,
    );
  });
  it("treats a broken response as a failure", async () => {
    const res = await addAddress("a@example.test", async () => json(201, { ok: true, data: {} }));
    expect(res).toEqual({ outcome: "refused", alert: "failed" });
  });
});

describe("removing an address", () => {
  it("encodes the address in the path", async () => {
    const f = mock.fn(async (_u: string, _i?: RequestInit) =>
      json(200, { ok: true, data: { entry: { email: "a+b@example.test" } } }),
    );
    const res = await removeAddress("a+b@example.test", f);
    const [url, init] = f.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/admin/allowlist/a%2Bb%40example.test");
    expect(init.method).toBe("DELETE");
    expect(res).toEqual({ outcome: "removed" });
  });
  it.each([
    [409, "identity.first_admin_protected", "first_admin_protected"],
    [404, "identity.allowlist_entry_not_found", "allowlist_entry_not_found"],
  ])("reads the refusal %i %s", async (status, code, alert) => {
    expect(await removeAddress("a@example.test", async () => refusal(status, code)())).toEqual({
      outcome: "refused",
      alert,
    });
  });
});

describe("the screen state around a write", () => {
  const add = { kind: "add", email: "new@example.test" } as const;
  const remove = { kind: "remove", email: "a@example.test" } as const;

  it("marks the write as busy and clears the alert", () => {
    const state = beginWrite(ready({ alert: { code: "failed", retry: add } }), add);
    expect(state.busy).toEqual(add);
    expect(state.alert).toBeNull();
  });
  it("clears the field and shows the new row after 201", () => {
    const state = afterWrite(ready(), add, {
      outcome: "added",
      entry: entry("new@example.test", { addedAt: "2026-12-23T00:00:00.000Z" }),
    });
    expect(state.draft).toBe("");
    expect(state.busy).toBeNull();
    expect(state.entries.map((e) => e.email)).toEqual(["new@example.test", "a@example.test"]);
  });
  it("keeps the list and says so after 200", () => {
    const state = afterWrite(ready(), add, { outcome: "listed", entry: entry("a@example.test") });
    expect(state.entries).toHaveLength(1);
    expect(state.alert).toEqual({ code: "already" });
  });
  it("keeps the list and the typed text after a refusal, with no retry", () => {
    const state = afterWrite(ready(), add, { outcome: "refused", alert: "user_limit_reached" });
    expect(state.status).toBe("ready");
    expect(state.draft).toBe(" New@Example.test ");
    expect(state.entries).toHaveLength(1);
    expect(state.alert).toEqual({ code: "user_limit_reached" });
  });
  it("offers a retry after an unexpected failure", async () => {
    const result = await addAddress("new@example.test", async () =>
      Promise.reject(new Error("offline")),
    );
    const state = afterWrite(ready(), add, result);
    expect(state.alert).toEqual({ code: "failed", retry: add });
    expect(state.entries).toHaveLength(1);
    expect(state.draft).toBe(" New@Example.test ");
  });
  it("drops the row and closes it after a removal", () => {
    const state = afterWrite(ready({ open: "a@example.test" }), remove, { outcome: "removed" });
    expect(state.entries).toEqual([]);
    expect(state.open).toBeNull();
  });
  it("keeps the row when a removal is refused", () => {
    const state = afterWrite(ready(), remove, {
      outcome: "refused",
      alert: "first_admin_protected",
    });
    expect(state.entries).toHaveLength(1);
  });
  it.each(["stale", "forbidden"] as const)("turns to %s after such an action", (outcome) => {
    expect(afterWrite(ready(), remove, { outcome }).status).toBe(outcome);
  });
});
