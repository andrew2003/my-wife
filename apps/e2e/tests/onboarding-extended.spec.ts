import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { EventEnvelope } from "@my-wife/contracts";
import { createFaultService, InMemoryFaultStore, summarizeWaivedFaults } from "@my-wife/rules";
import type { IncidentWindow } from "@my-wife/rules";
import {
  ADMIN_USER,
  startOnboardingWorld,
  type OnboardingWorld,
} from "../support/onboarding-world";

/**
 * Scenario 1, extended: the account lifecycle on simulated time, past the walk of
 * `onboarding.spec.ts`.
 *
 * Monday 2026-12-07 (Asia/Ho_Chi_Minh, default cycle of 4 weeks).
 *
 * - Allowlist: an unlisted address gets no account; a listed one starts in `onboarding`.
 * - Required items: each is missing until its real fact or recorded statement; the account becomes
 *   `active` only when none is left.
 * - Contract per cycle: a new cycle asks for a new signature, loosening stays locked to the cycle
 *   end, a repeat signature changes nothing.
 * - Admin incident: only an admin declares it, it is audited without personal data, a fault in
 *   its window is waived with the incident as cause, one outside it is recorded.
 * - Suspension: removing an address locks the account and keeps its penalties; adding it again
 *   restores it, to `onboarding` when setup was never finished.
 * The steps build on the state of the previous one.
 */
async function step(name: string, run: () => Promise<void>): Promise<void> {
  try {
    await run();
  } catch (err) {
    throw new Error(`step failed: ${name}`, { cause: err });
  }
}

const START = "2026-12-07T03:00:00.000Z"; // 10:00 local
const EMAIL = "newcomer@example.test";
const OTHER_EMAIL = "unfinished@example.test";
const LLM_KEY = "sk-made-up-secret-1234567890";
const CYCLE_ONE = randomUUID();
const CYCLE_TWO = randomUUID();
/** The required items of spec 40 section 7, in display order. */
const REQUIRED = [
  "connect_channel",
  "llm_key",
  "time_zone",
  "notifications_camera_install",
  "receipt_email_commitment",
  "bank_accounts",
  "forwarding_confirmation",
  "mail_forwarding",
  "sign_contract",
];

let world: OnboardingWorld;
let user: string;

beforeAll(async () => {
  world = await startOnboardingWorld({ start: START });
});
afterAll(async () => {
  await world.stop();
});

const as = (method: "GET" | "POST" | "PUT" | "DELETE", path: string, body?: unknown) =>
  world.call("identity", user, method, path, body);
const signIn = (email: string) =>
  world.call("identity", ADMIN_USER, "POST", "/auth/google", { idToken: email });
const progress = async () => {
  const res = await as("GET", "/onboarding/progress");
  expect(res.status).toBe(200);
  return res.json!.data as { state: string; missing: string[] };
};
const record = (step: string, skipped = false) =>
  as("POST", "/onboarding/steps", { step, skipped });
const contractStatus = async () =>
  (await world.call("rules", user, "GET", "/contracts/status")).json!.data;
const sign = async (cycleId: string) =>
  (await world.call("rules", user, "POST", "/contracts/sign", { cycleId })).json!.data.contract as {
    id: string;
    version: number;
  };

it("onboarding extended: allowlist, required items, contract, incident, suspension", async () => {
  await step("only a listed address gets an account, which starts in onboarding", async () => {
    const refused = await signIn(EMAIL);
    expect(refused.status).toBe(403);
    expect(refused.json!.error!.code).toBe("identity.not_allowed");

    expect((await world.admin("POST", "/admin/allowlist", { email: EMAIL })).status).toBe(201);
    const signedIn = await signIn(EMAIL);
    expect(signedIn.status).toBe(200);
    expect(signedIn.json!.data.user.state).toBe("onboarding");
    user = signedIn.json!.data.user.id as string;
    expect(world.types()).not.toContain("user.activated");
  });

  await step("setup answers are kept and ending step 2 makes a budget draft", async () => {
    const answers = await as("POST", "/onboarding/setup-answers", {
      answers: { "routine.wake.time": "06:15" },
    });
    expect(answers.status).toBe(200);
    expect(answers.json!.data.changedKeys).toEqual(["routine.wake.time"]);
    expect((await record("qa_templates")).status).toBe(200);
    expect((await as("GET", "/settings")).json!.data.values["routine.wake.time"]).toBe("06:15");
    expect(world.types()).toContain("cycle.draft_created");
  });

  await step("every required item is missing and finishing names them", async () => {
    expect(await progress()).toMatchObject({ state: "onboarding", missing: REQUIRED });
    const early = await as("POST", "/onboarding/finish");
    expect(early.status).toBe(409);
    expect(early.json!.error).toMatchObject({
      code: "identity.setup_incomplete",
      missing: REQUIRED,
    });
  });

  await step("each required item turns on its real fact or the user's statement", async () => {
    const done = new Set<string>();
    const completes = async (item: string, fact: () => unknown) => {
      await fact();
      done.add(item);
      expect((await progress()).missing).toEqual(REQUIRED.filter((i) => !done.has(i)));
    };

    await completes("connect_channel", () => (world.checks.channelLinked = true));

    const saved = await as("PUT", "/secrets/llm_key", { value: LLM_KEY });
    expect(saved.status).toBe(200);
    expect(saved.text).not.toContain(LLM_KEY);
    expect((await as("GET", "/secrets")).text).not.toContain(LLM_KEY);
    // Storing is not enough: the item follows the key test of `ai`.
    expect((await progress()).missing).toContain("llm_key");
    await completes("llm_key", () => (world.checks.llmKeyValid = true));

    // A statement cannot be skipped.
    const skipped = await record("time_zone", true);
    expect(skipped.status).toBe(400);
    expect(skipped.json!.error!.code).toBe("identity.step_required");
    await completes("time_zone", () => record("time_zone"));
    await completes("notifications_camera_install", () =>
      as("POST", "/consents", { kind: "camera", textVersion: 1 }),
    );
    await completes("receipt_email_commitment", () => record("receipt_email_commitment"));
    await completes("bank_accounts", () => (world.checks.bankAccountsComplete = true));
    await completes("forwarding_confirmation", () => record("forwarding_confirmation"));
    // A recorded "done" never stands in for the test transactions.
    await record("mail_forwarding");
    expect((await progress()).missing).toContain("mail_forwarding");
    await completes("mail_forwarding", () => (world.checks.forwardingVerified = true));
    await completes("sign_contract", () => record("sign_contract"));
  });

  await step("with nothing missing the account becomes active, once", async () => {
    expect((await as("POST", "/onboarding/finish")).json!.data).toEqual({ state: "active" });
    expect((await as("POST", "/onboarding/finish")).json!.data).toEqual({ state: "active" });
    expect(world.ofType("onboarding.completed")).toHaveLength(1);
    expect(world.ofType("user.activated")).toHaveLength(1);
    const again = await signIn(EMAIL);
    expect(again.json!.data).toMatchObject({ user: { state: "active" }, setup: null });
  });

  await step("a cycle opens and asks for a signature; loosening stays locked", async () => {
    expect(
      (
        await world.postEvent("cycle.opened", user, "/events/cycle-opened", {
          cycleId: CYCLE_ONE,
          sequence: 1,
          firstDay: "2026-12-07",
        })
      ).status,
    ).toBe(200);
    expect(await contractStatus()).toMatchObject({
      cycleId: CYCLE_ONE,
      contractRequired: true,
      looseningLockedUntil: "2027-01-03T17:00:00.000Z", // Monday 4 January, local midnight
    });
  });

  await step("signing once satisfies the cycle; a repeat changes nothing", async () => {
    const first = await sign(CYCLE_ONE);
    expect(first.version).toBe(1);
    expect(await contractStatus()).toMatchObject({ cycleId: CYCLE_ONE, contractRequired: false });
    expect(await sign(CYCLE_ONE)).toEqual(first);
    expect(world.ofType("contract.signed")).toHaveLength(1);
  });

  await step("an overspend in the trial is suspended, not due", async () => {
    await world.emit("overspend.detected", user, {
      cycleId: CYCLE_ONE,
      weekIndex: 1,
      categoryId: randomUUID(),
      priority: "want",
      weeklyLimitVnd: 100_000,
      spentVnd: 150_000,
      excessVnd: 50_000,
    });
    const penalties = (await world.call("rules", user, "GET", "/penalties")).json!.data;
    expect(penalties.penalties).toHaveLength(1);
    expect(penalties.penalties[0]).toMatchObject({ status: "suspended" });
    expect(world.types()).toContain("penalty.suspended");
    expect(world.types()).not.toContain("penalty.issued");
  });

  await step("the next cycle asks for its own new signature", async () => {
    await world.clock.advanceTo("2027-01-03T17:00:00.000Z"); // Monday 4 January, local midnight
    await world.postEvent("cycle.opened", user, "/events/cycle-opened", {
      cycleId: CYCLE_TWO,
      sequence: 2,
      firstDay: "2027-01-04",
    });
    expect(await contractStatus()).toMatchObject({ cycleId: CYCLE_TWO, contractRequired: true });
    const second = await sign(CYCLE_TWO);
    expect(second.version).toBe(1);
    expect(await contractStatus()).toMatchObject({ cycleId: CYCLE_TWO, contractRequired: false });
    const signed = world.ofType("contract.signed");
    expect(signed).toHaveLength(2);
    expect(signed.map((e) => (e.payload as { cycleId: string }).cycleId)).toEqual([
      CYCLE_ONE,
      CYCLE_TWO,
    ]);
  });

  let incidentId = "";
  await step("only an admin declares an incident, and the action is audited", async () => {
    await world.clock.advanceTo("2027-01-05T03:00:00.000Z");
    const body = {
      startsAt: "2027-01-05T07:00:00.000Z", // 14:00 local
      endsAt: "2027-01-05T07:30:00.000Z",
      scope: "all",
      reason: "Platform outage",
    };
    const refused = await as("POST", "/admin/incidents", body);
    expect(refused.status).toBe(403);
    expect(refused.json!.error!.code).toBe("identity.forbidden");
    expect((await world.admin("POST", "/admin/incidents", { ...body, reason: "  " })).status).toBe(
      400,
    );
    const declared = await world.admin("POST", "/admin/incidents", body);
    expect(declared.status).toBe(201);
    incidentId = declared.json!.data.incident.id;
    expect(declared.json!.data.incident).toMatchObject({
      state: "ended",
      reason: "Platform outage",
    });
    expect(world.ofType("incident.declared")).toHaveLength(1);

    const audit = (await world.admin("GET", "/admin/audit?action=incident")).json!.data.entries;
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actorId: ADMIN_USER, action: "incident.declared" });
    expect(JSON.stringify(audit)).not.toContain(EMAIL);
    expect((await as("GET", "/admin/audit")).status).toBe(403);
  });

  await step(
    "a fault inside the incident is waived with it as cause, one outside is not",
    async () => {
      const store = new InMemoryFaultStore();
      const published: EventEnvelope[] = [];
      // The rules app does not read incidents yet; its fault service takes them from this port.
      const faults = createFaultService({
        store,
        publish: (e) => void published.push(e),
        listIncidents: async () =>
          (
            (await world.admin("GET", "/admin/incidents")).json!.data.incidents as IncidentWindow[]
          ).filter((i) => i.id === incidentId),
      });
      const detected = (signalRef: string, occurredAt: string) =>
        ({
          id: randomUUID(),
          type: "fault.detected",
          userId: user,
          occurredAt,
          schemaVersion: 1,
          payload: {
            signalRef,
            type: "wake_late",
            occurredAt,
            reason: "none",
            reasonRef: null,
            reasonKind: null,
            overlapsOutage: false,
          },
        }) as EventEnvelope;
      const inside = await faults.onFaultDetected(
        detected("in-window", "2027-01-05T07:10:00.000Z"),
        world.clock.now(),
      );
      const outside = await faults.onFaultDetected(
        detected("out-of-window", "2027-01-05T07:45:00.000Z"),
        world.clock.now(),
      );
      expect(inside.status).toBe("final");
      expect(outside.status).toBe("pending_reason");
      const waived = published.filter((e) => e.type === "fault.final");
      expect(waived).toHaveLength(1);
      expect(waived[0]!.payload).toMatchObject({
        cause: "admin_incident",
        outcome: "waived_system",
      });
      // A fault waived at detection is only announced as final; the user is not asked about it.
      const opened = published.filter((e) => e.type === "fault.opened");
      expect(opened).toHaveLength(1);
      expect(opened[0]!.payload).toMatchObject({ occurredAt: "2027-01-05T07:45:00.000Z" });

      const report = summarizeWaivedFaults(
        store.list(user),
        new Date("2027-01-04T17:00:00.000Z"),
        new Date("2027-01-11T17:00:00.000Z"),
      );
      expect(report.items).toHaveLength(1);
      expect(report.items[0]).toMatchObject({ cause: "admin_incident", type: "wake_late" });
      // The affected user reads the reason of the incident behind the waiver.
      const seen = await as("GET", `/incidents/${incidentId}`);
      expect(seen.json!.data.incident.reason).toBe("Platform outage");
    },
  );

  await step("an open incident ends and a mistaken one is cancelled, both audited", async () => {
    await world.clock.advanceTo("2027-01-05T09:00:00.000Z");
    const open = await world.admin("POST", "/admin/incidents", {
      startsAt: "2027-01-05T08:00:00.000Z",
      endsAt: null,
      scope: "all",
      reason: "Queue stalled",
    });
    expect(open.json!.data.incident.state).toBe("active");
    const ended = await world.admin(
      "POST",
      `/admin/incidents/${open.json!.data.incident.id}/end`,
      {},
    );
    expect(ended.json!.data.incident).toMatchObject({
      state: "ended",
      endsAt: world.clock.now().toISOString(),
    });
    const cancelled = await world.admin("POST", `/admin/incidents/${incidentId}/cancel`);
    expect(cancelled.json!.data.incident.state).toBe("cancelled");
    expect((await world.admin("POST", `/admin/incidents/${incidentId}/cancel`)).status).toBe(409);
    expect(world.ofType("incident.ended")).toHaveLength(1);
    expect(world.ofType("incident.cancelled")).toHaveLength(1);
    const actions = (await world.admin("GET", "/admin/audit")).json!.data.entries.map(
      (e: { action: string }) => e.action,
    );
    expect(actions).toEqual(
      expect.arrayContaining(["incident.declared", "incident.ended", "incident.cancelled"]),
    );
  });

  await step("removing an address suspends the account and keeps its penalties", async () => {
    expect((await world.admin("DELETE", `/admin/allowlist/${EMAIL}`)).status).toBe(200);
    expect(world.ofType("user.suspended").map((e) => e.userId)).toEqual([user]);
    const refused = await signIn(EMAIL);
    expect(refused.status).toBe(403);
    expect(refused.json!.error!.code).toBe("identity.not_allowed");
    const penalties = (await world.call("rules", user, "GET", "/penalties")).json!.data;
    expect(penalties.penalties).toHaveLength(1);

    await world.admin("POST", "/admin/allowlist", { email: EMAIL });
    expect((await signIn(EMAIL)).json!.data.user).toMatchObject({ id: user, state: "active" });
  });

  await step("an account that never finished setup is restored to onboarding", async () => {
    await world.admin("POST", "/admin/allowlist", { email: OTHER_EMAIL });
    const first = await signIn(OTHER_EMAIL);
    expect(first.json!.data.user.state).toBe("onboarding");
    await world.admin("DELETE", `/admin/allowlist/${OTHER_EMAIL}`);
    expect((await signIn(OTHER_EMAIL)).status).toBe(403);
    await world.admin("POST", "/admin/allowlist", { email: OTHER_EMAIL });
    expect((await signIn(OTHER_EMAIL)).json!.data.user.state).toBe("onboarding");
  });
});
