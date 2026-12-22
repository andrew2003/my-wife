import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import en from "../locales/en.json";
import { FocusSessionScreen } from "../components/focus-session-screen";
import { findRunningSession, loadFocusSession, loadOpenTicket } from "../lib/focus-session";

// Like the real `redirect`, this one never returns.
const redirect = vi.fn((to: string): never => {
  throw new Error(`redirect ${to}`);
});
vi.mock("next/navigation", () => ({ redirect: (to: string) => redirect(to) }));
vi.mock("../lib/request-context", () => ({ getRequestContext: async () => ({ locale: "en" }) }));

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const NOW = new Date("2026-11-28T18:30:00.000Z"); // 29 November in Asia/Ho_Chi_Minh

function server(tasks: Record<string, unknown[]>, sessions: Record<string, string>) {
  return vi.fn(async (url: string) => {
    const u = new URL(url, "http://web");
    if (u.pathname === "/api/settings") {
      return json(200, {
        ok: true,
        data: { values: { "calendar.time_zone": "Asia/Ho_Chi_Minh" } },
      });
    }
    if (u.pathname === "/api/checklist") {
      const date = u.searchParams.get("date")!;
      return json(200, { ok: true, data: { date, tasks: tasks[date] ?? [] } });
    }
    const id = sessions[u.searchParams.get("taskId") ?? ""];
    const plannedEndAt = new Date(NOW.getTime() + (id?.startsWith("old") ? -1 : 1) * 60_000);
    const session = {
      id,
      taskId: u.searchParams.get("taskId"),
      startedAt: NOW.toISOString(),
      durationMinutes: 25,
      endedAt: null,
      plannedEndAt: plannedEndAt.toISOString(),
      remainingSeconds: id?.startsWith("old") ? 0 : 60,
      phase: "work",
      monitoringPaused: false,
      break: null,
      serverNow: NOW.toISOString(),
    };
    return id
      ? json(200, { ok: true, data: { session } })
      : json(200, { ok: true, data: { session: null } });
  });
}

describe("findRunningSession", () => {
  it("reads the session of the task the schedule card links to", async () => {
    const f = server({}, { t1: "s1" });
    expect(await findRunningSession("t1", NOW, f)).toEqual({ status: "found", sessionId: "s1" });
    expect(f.mock.calls.map(([u]) => u)).toEqual(["/api/sessions/active?taskId=t1"]);
  });
  it("finds the running task of today when no task is named", async () => {
    const f = server(
      {
        "2026-11-28": [
          { id: "done", state: "done" },
          { id: "t2", state: "in_progress" },
        ],
      },
      { t2: "s2" },
    );
    expect(await findRunningSession(null, NOW, f)).toEqual({ status: "found", sessionId: "s2" });
  });
  it("also looks at the day in the user's time zone", async () => {
    const f = server({ "2026-11-29": [{ id: "t3", state: "in_progress" }] }, { t3: "s3" });
    expect(await findRunningSession(null, NOW, f)).toEqual({ status: "found", sessionId: "s3" });
  });
  const twoRunning = {
    "2026-11-28": [
      { id: "a", state: "in_progress" },
      { id: "b", state: "in_progress" },
    ],
  };
  it("does not let a session whose time ran out hide one that still runs", async () => {
    const f = server(twoRunning, { a: "old-a", b: "s-b" });
    expect(await findRunningSession(null, NOW, f)).toEqual({ status: "found", sessionId: "s-b" });
  });
  it("falls back to an unended session whose time ran out", async () => {
    const f = server(twoRunning, { a: "old-a" });
    expect(await findRunningSession(null, NOW, f)).toEqual({ status: "found", sessionId: "old-a" });
  });
  it("finds a paused session whose planned end has passed and shows its frozen time", async () => {
    const past = new Date(NOW.getTime() - 60_000).toISOString();
    const view = (id: string, over: object) => ({
      id,
      taskId: "task",
      startedAt: past,
      durationMinutes: 25,
      endedAt: null,
      plannedEndAt: past,
      remainingSeconds: 0,
      phase: "work",
      monitoringPaused: false,
      pause: null,
      break: null,
      serverNow: NOW.toISOString(),
      ...over,
    });
    const paused = view("paused", {
      remainingSeconds: 420,
      monitoringPaused: true,
      pause: { startedAt: past, endsAt: new Date(NOW.getTime() + 60_000).toISOString() },
    });
    const f = vi.fn(async (url: string) => {
      const u = new URL(url, "http://web");
      if (u.pathname === "/api/sessions/paused") {
        return json(200, { ok: true, data: { session: paused } });
      }
      if (u.pathname === "/api/settings") return json(200, { ok: true, data: { values: {} } });
      if (u.pathname === "/api/checklist") {
        const tasks = [
          { id: "a", state: "in_progress" },
          { id: "b", state: "in_progress" },
        ];
        return json(200, { ok: true, data: { date: u.searchParams.get("date"), tasks } });
      }
      const session = u.searchParams.get("taskId") === "a" ? view("old", {}) : paused;
      return json(200, { ok: true, data: { session } });
    });
    expect(await findRunningSession(null, NOW, f)).toEqual({
      status: "found",
      sessionId: "paused",
    });
    const session = await loadFocusSession("paused", { now: () => NOW.getTime() }, f);
    expect(session?.phase).toBe("work");
    expect(session?.remainingSeconds).toBe(420);
    expect(session?.pause).not.toBeNull();
  });
  it("reports none when nothing runs", async () => {
    const f = server({ "2026-11-28": [{ id: "t4", state: "in_progress" }] }, {});
    expect(await findRunningSession(null, NOW, f)).toEqual({ status: "none" });
  });
  it("reports none for a named task without a running session", async () => {
    expect(await findRunningSession("t1", NOW, server({}, {}))).toEqual({ status: "none" });
  });
  it("reports an error when a read fails", async () => {
    const f = vi.fn(async () => json(500, { ok: false }));
    expect(await findRunningSession(null, NOW, f)).toEqual({ status: "error" });
    expect(await findRunningSession("t1", NOW, f)).toEqual({ status: "error" });
  });
  it("reports an error for a session that does not match the contract", async () => {
    const session = { id: "s1", plannedEndAt: NOW.toISOString(), serverNow: NOW.toISOString() };
    const f = vi.fn(async () => json(200, { ok: true, data: { session } }));
    expect(await findRunningSession("t1", NOW, f)).toEqual({ status: "error" });
  });
});

describe("loadOpenTicket", () => {
  const read = (body: unknown, status = 200) =>
    loadOpenTicket(vi.fn(async () => json(status, body)));
  const answerBy = "2026-11-28T18:31:00.000Z";

  it("reads the open ticket and its deadline", async () => {
    expect(await read({ ok: true, data: { ticket: { id: "k1", answerBy } } })).toEqual({
      ticketId: "k1",
      answerByMs: Date.parse(answerBy),
      signal: null,
    });
    const named = { id: "k2", answerBy, signal: "no_face" };
    expect(await read({ ok: true, data: { ticket: named } })).toMatchObject({ signal: "no_face" });
  });
  it("is null without a ticket, on a refusal or on an off-contract answer", async () => {
    expect(await read({ ok: true, data: { ticket: null } })).toBeNull();
    expect(await read({ ok: false, error: { code: "monitor.unauthenticated" } }, 401)).toBeNull();
    expect(await read({ ok: true, data: { ticket: { id: "", answerBy } } })).toBeNull();
  });
});

describe("focus screen without a session id", () => {
  it("shows loading while it looks for the running session, not the empty state", () => {
    const html = renderToStaticMarkup(
      createElement(FocusSessionScreen, {
        locale: "en",
        sessionId: "",
        heartbeatEverySeconds: 30,
      }),
    );
    expect(html).toContain(en["focus.loading"]);
    expect(html).not.toContain(en["focus.empty"]);
  });
});

describe("/schedule/focus and /monitor", () => {
  it("/schedule/focus is the screen and hands the task and the session to it", async () => {
    const { default: FocusPage } = await import("../app/schedule/focus/page");
    const el = await FocusPage({
      searchParams: Promise.resolve({ taskId: "a:b", sessionId: "s" }),
    });
    expect(el.props).toMatchObject({ taskId: "a:b", sessionId: "s", locale: "en" });
    const bare = await FocusPage({ searchParams: Promise.resolve({}) });
    expect(bare.props).toMatchObject({ sessionId: "" });
    expect(redirect).not.toHaveBeenCalled();
  });
  it("/monitor sends old links to /schedule/focus, keeping the task and the session", async () => {
    const { default: MonitorPage } = await import("../app/monitor/page");
    const open = (query: { taskId?: string; sessionId?: string }) =>
      MonitorPage({ searchParams: Promise.resolve(query) });
    await expect(open({ taskId: "a:b" })).rejects.toThrow("redirect /schedule/focus?taskId=a%3Ab");
    await expect(open({ sessionId: "s1" })).rejects.toThrow(
      "redirect /schedule/focus?sessionId=s1",
    );
    await expect(open({})).rejects.toThrow(/^redirect \/schedule\/focus$/);
  });
});
