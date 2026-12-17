import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { OpenReasonTicketResponseSchema, SETTINGS } from "@my-wife/contracts";
import { createApp } from "../src/index";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const T0 = Date.parse("2026-12-16T03:00:00.000Z");
const at = (sec: number) => new Date(T0 + sec * 1000);
const GAP = SETTINGS["monitor.heartbeat_missing_seconds"].default;
const CHAT = SETTINGS["monitor.urgent_chat_after_seconds"].default;
const SILENT = SETTINGS["monitor.urgent_silent_fault_after_seconds"].default;

/** A session of `u1` whose heartbeat is missing, so one ticket is open at `GAP` seconds. */
async function setup(
  settings: Record<string, unknown> = {},
  sendUrgent: () => Promise<void> = async () => undefined,
) {
  let nowMs = T0;
  const app = await createApp(config, {
    now: () => new Date(nowMs),
    readSettings: async () => settings,
    sendUrgent,
  });
  const setNow = (sec: number) => void (nowMs = T0 + sec * 1000);
  const open = async (user = "u1") => {
    const res = await app.inject({
      method: "GET",
      url: "/tickets/open",
      headers: { "x-user-id": user },
    });
    expect(res.statusCode).toBe(200);
    expect(OpenReasonTicketResponseSchema.safeParse(res.json()).success).toBe(true);
    return res.json().data as { ticket: { id: string; answerBy: string } | null };
  };
  const loseHeartbeat = async () => {
    await app.inject({
      method: "POST",
      url: "/sessions/start",
      headers: { "x-user-id": "u1" },
      payload: { taskId: "t1", profile: "camera", deviceId: "dev-a" },
    });
    const { tickets } = await app.runGapCheck(at(GAP));
    setNow(GAP);
    return tickets[0] as string;
  };
  return { app, open, loseHeartbeat, setNow };
}

describe("GET /tickets/open", () => {
  it("answers { ticket: null } when there is no open ticket", async () => {
    const s = await setup();
    expect(await s.open()).toEqual({ ticket: null });
  });

  it("requires a user", async () => {
    const s = await setup();
    const res = await s.app.inject({ method: "GET", url: "/tickets/open" });
    expect(res.statusCode).toBe(401);
  });

  it("returns the open ticket to its owner, due at the chat delay", async () => {
    const s = await setup();
    const id = await s.loseHeartbeat();
    expect(await s.open()).toEqual({
      ticket: { id, signal: "heartbeat_lost", answerBy: at(GAP + CHAT).toISOString() },
    });
  });

  it("hides the ticket from another user", async () => {
    const s = await setup();
    await s.loseHeartbeat();
    expect(await s.open("u2")).toEqual({ ticket: null });
  });

  it("keeps an escalated ticket, due at the silence deadline from the first send", async () => {
    const s = await setup();
    const id = await s.loseHeartbeat();
    await s.app.runUrgentJob(at(GAP + 1));
    await s.app.runUrgentJob(at(GAP + CHAT));
    s.setNow(GAP + CHAT);
    expect(await s.open()).toEqual({
      ticket: { id, signal: "heartbeat_lost", answerBy: at(GAP + 1 + SILENT).toISOString() },
    });
  });

  it("follows the user's own delays", async () => {
    const s = await setup({
      "monitor.urgent_chat_after_seconds": 20,
      "monitor.urgent_silent_fault_after_seconds": 90,
    });
    const id = await s.loseHeartbeat();
    expect((await s.open()).ticket).toEqual({
      id,
      signal: "heartbeat_lost",
      answerBy: at(GAP + 20).toISOString(),
    });
    s.setNow(GAP + 20);
    expect((await s.open()).ticket).toEqual({
      id,
      signal: "heartbeat_lost",
      answerBy: at(GAP + 90).toISOString(),
    });
  });

  it("does not return an answered ticket", async () => {
    const s = await setup();
    const id = await s.loseHeartbeat();
    await s.app.inject({
      method: "POST",
      url: "/reasons",
      headers: { "x-user-id": "u1" },
      payload: { ticketId: id, kind: "water" },
    });
    expect(await s.open()).toEqual({ ticket: null });
  });

  it("does not return an expired ticket", async () => {
    const s = await setup();
    await s.loseHeartbeat();
    await s.app.runUrgentJob(at(GAP));
    await s.app.runUrgentJob(at(GAP + SILENT));
    s.setNow(GAP + SILENT);
    expect(await s.open()).toEqual({ ticket: null });
  });

  it("does not return a ticket past its silence deadline before the job has run", async () => {
    const s = await setup();
    await s.loseHeartbeat();
    await s.app.runUrgentJob(at(GAP));
    s.setNow(GAP + SILENT);
    expect(await s.open()).toEqual({ ticket: null });
  });

  it("does not return an undelivered ticket past the silence delay from its creation", async () => {
    const s = await setup({}, async () => {
      throw new Error("notify is down");
    });
    const id = await s.loseHeartbeat();
    await s.app.runUrgentJob(at(GAP));
    s.setNow(GAP + SILENT - 1);
    expect((await s.open()).ticket?.id).toBe(id);
    s.setNow(GAP + SILENT);
    expect(await s.open()).toEqual({ ticket: null });
  });

  it("returns the answerable ticket whose deadline comes first", async () => {
    const s = await setup();
    const id = await s.loseHeartbeat();
    const first = s.app.monitorState.tickets.all()[0]!;
    s.app.monitorState.tickets.add({
      ...first,
      id: "later",
      signalRef: "later",
      createdAt: at(GAP + 10).toISOString(),
    });
    s.setNow(GAP + 10);
    expect((await s.open()).ticket).toEqual({
      id,
      signal: "heartbeat_lost",
      answerBy: at(GAP + CHAT).toISOString(),
    });
  });
});
