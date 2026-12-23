import { randomBytes, randomUUID } from "node:crypto";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import { InMemoryPenaltyStore, InMemoryTrialStore } from "@my-wife/rules";
import { SimClock } from "@my-wife/test-kit";
// The dev runner exports no package entry point; the scenario mounts it from its sources.
import { startAll } from "../../dev-runner/src/runner";
// Not an e2e dependency; the same sources the dev runner mounts.
import { createMemoryStore } from "../../../services/identity/src/store";

export const ADMIN_USER = "0190a0a0-0000-7000-8000-0000000000a9";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Json = { ok: boolean; data?: any; error?: { code: string } };

/**
 * The identity, rules, schedule and budget services of the account lifecycle in one process
 * through the dev runner, on one `SimClock`. Accounts are created the way a real one is: an
 * admin allowlist entry followed by a Google sign-in. Calls carry the user id (and the admin
 * role) the gateway would set after verifying a session.
 *
 * The real setup checks that belong to notify, ai, budget and ingest (a linked channel, a tested
 * LLM key, complete bank accounts, their read test transactions) are switches the scenario flips.
 */
export async function startOnboardingWorld(opts: { start: string }) {
  const config = loadConfig({
    SESSION_SECRET: "x".repeat(32),
    LOG_LEVEL: "silent",
    UI_LANGUAGE: "en",
    SECRETS_MASTER_KEY: randomBytes(32).toString("base64"),
  });
  const clock = new SimClock(opts.start);
  const now = () => clock.now();
  const events: EventEnvelope[] = [];
  const store = createMemoryStore();
  const checks = {
    channelLinked: false,
    llmKeyValid: false,
    bankAccountsComplete: false,
    forwardingVerified: false,
  };

  const runner = await startAll(config, {
    ephemeralPorts: true,
    onEvent: (e) => void events.push(e),
    identity: {
      now,
      store,
      googleVerifier: async (idToken) => ({ email: idToken }),
      checks: {
        channelLinked: async () => checks.channelLinked,
        llmKeyValid: async () => checks.llmKeyValid,
        bankAccountsComplete: async () => checks.bankAccountsComplete,
        forwardingVerified: async () => checks.forwardingVerified,
      },
    },
    budget: { now },
    schedule: { now },
    rules: {
      now,
      penaltyStore: new InMemoryPenaltyStore(),
      trialStore: new InMemoryTrialStore(),
    },
    // The identity publisher is wrapped by the runner; events of every service reach `onEvent`.
  });

  const call = async (
    service: "identity" | "rules" | "schedule" | "budget",
    userId: string,
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    body?: unknown,
    role?: "admin",
  ) => {
    const withBody = method === "POST" || method === "PUT";
    const res = await fetch(`${runner.urls[service]}${path}`, {
      method,
      headers: {
        // Fastify refuses a JSON content type with an empty body.
        ...(withBody ? { "content-type": "application/json" } : {}),
        "x-user-id": userId,
        ...(role ? { "x-user-role": role } : {}),
      },
      ...(withBody ? { body: JSON.stringify(body ?? {}) } : {}),
    });
    const text = await res.text();
    let json: Json | undefined;
    try {
      json = JSON.parse(text) as Json;
    } catch {
      json = undefined;
    }
    return { status: res.status, json, text, headers: res.headers };
  };

  const envelope = (type: EventEnvelope["type"], userId: string, payload: unknown) =>
    ({
      id: randomUUID(),
      type,
      userId,
      occurredAt: now().toISOString(),
      schemaVersion: 1,
      payload,
    }) as EventEnvelope;

  return {
    clock,
    checks,
    urls: runner.urls,
    events,
    types: () => events.map((e) => e.type),
    ofType: <T extends EventEnvelope["type"]>(type: T) =>
      events.filter((e) => e.type === type) as EventEnvelope<T>[],
    call,
    admin: (method: "GET" | "POST" | "DELETE", path: string, body?: unknown) =>
      call("identity", ADMIN_USER, method, path, body, "admin"),
    /** Routes a complete event as the bus would. */
    emit: (type: EventEnvelope["type"], userId: string, payload: unknown) =>
      runner.publish(envelope(type, userId, payload)),
    /** Posts an event to a rules internal entry (the dev runner does not route every subject). */
    postEvent: (type: EventEnvelope["type"], userId: string, path: string, payload: unknown) =>
      fetch(`${runner.urls.rules}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(envelope(type, userId, payload)),
      }),
    stop: () => runner.stop(),
  };
}

export type OnboardingWorld = Awaited<ReturnType<typeof startOnboardingWorld>>;
