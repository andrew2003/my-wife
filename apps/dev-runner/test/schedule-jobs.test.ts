/**
 * MW-667 (#1546): `pnpm dev` runs the schedule service's timed jobs itself. This starts the real
 * `main.ts` and never calls a job: only the clock and the intervals are faked.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const USER = "0190a0a0-0000-7000-8000-000000000667";
const MIN = 60_000;

const env = {
  DEV_RUNNER_NO_NATS: "1",
  DEV_RUNNER_NO_REDIS: "1",
  DEV_RUNNER_EPHEMERAL_PORTS: "1",
  LOG_LEVEL: "silent",
  // Nothing of the developer's shell may turn the demo or another clock on.
  DEMO_LOGIN: "",
  DEMO_NOW: "",
  DEMO_CLOCK_START: "",
  E2E_SEED_SESSION: "",
  DATABASE_URL: "",
};

let urls: Record<string, string>;
let shutdown: (() => void) | undefined;

beforeAll(async () => {
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  // Monday 09:00 in Asia/Ho_Chi_Minh.
  vi.useFakeTimers({
    toFake: ["Date", "setInterval", "clearInterval"],
    now: new Date("2026-12-07T02:00:00.000Z"),
  });
  const log = vi.spyOn(console, "log");
  const before = process.listeners("SIGINT");
  await import("../src/main");
  const added = process.listeners("SIGINT").filter((l) => !before.includes(l));
  shutdown = () => added.forEach((listener) => listener("SIGINT"));
  const started = log.mock.calls
    .map(([line]) => String(line))
    .find((line) => line.includes("dev-runner started"));
  urls = (JSON.parse(started!) as { urls: Record<string, string> }).urls;
  log.mockRestore();
}, 60_000);

afterAll(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

async function send(method: string, url: string, body?: unknown, user = USER) {
  const res = await fetch(url, {
    method,
    headers: {
      "x-user-id": user,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = (await res.json()) as { ok: boolean; data: Record<string, unknown> };
  expect(json, `${url} ${res.status}`).toMatchObject({ ok: true });
  return json.data;
}

type Fault = { type: string; status: string };
const faults = async (user = USER) =>
  (await send("GET", `${urls.rules}/faults?limit=50`, undefined, user)).faults as Fault[];

/** One tick of the minute jobs. The timer does not await a run, so its calls get real time. */
async function tick() {
  await vi.advanceTimersByTimeAsync(MIN);
  await new Promise((resolve) => setTimeout(resolve, 300));
}

describe("schedule jobs in the dev runner", () => {
  it("opens a routine_missed fault when a committed window passes without a check-in", async () => {
    const { schedule } = urls;
    await send("POST", `${schedule}/weeks`, { firstDay: "2026-12-07" });
    await send("POST", `${schedule}/routines/level-changes`, {
      routineId: "dinner",
      from: "track",
      to: "commit",
    });
    await send("PUT", `${schedule}/routines/dinner`, {
      commit: { method: "button", graceMinutes: 30 },
    });

    // 18:45 local: the window (18:30-20:00) is open and nothing is missed yet.
    vi.setSystemTime(new Date("2026-12-07T11:45:00.000Z"));
    await vi.advanceTimersByTimeAsync(MIN);
    expect(await faults()).toEqual([]);

    // 20:35 local: the window and its grace have passed.
    vi.setSystemTime(new Date("2026-12-07T13:35:00.000Z"));
    await vi.advanceTimersByTimeAsync(MIN);
    await vi.waitFor(async () =>
      expect(await faults()).toEqual([
        expect.objectContaining({ type: "routine_missed", status: "pending_reason" }),
      ]),
    );
  });

  it("opens no fault for a committed window moved into the past", async () => {
    const { schedule } = urls;
    const user = "0190a0a0-0000-7000-8000-000000000668";
    // Tuesday 09:00 local: dinner is committed well before its window.
    vi.setSystemTime(new Date("2026-12-08T02:00:00.000Z"));
    await send("POST", `${schedule}/weeks`, { firstDay: "2026-12-07" }, user);
    await send(
      "POST",
      `${schedule}/routines/level-changes`,
      { routineId: "dinner", from: "track", to: "commit" },
      user,
    );
    await tick();
    vi.setSystemTime(new Date("2026-12-08T08:00:00.000Z"));
    // 15:00 local. The window becomes 12:00-13:30, over before anyone saw it open.
    await send(
      "PUT",
      `${schedule}/routines/dinner`,
      { time: "12:00", commit: { method: "button", graceMinutes: 30 } },
      user,
    );
    await tick();
    expect(await faults(user)).toEqual([]);
  });

  it("stops every interval on shutdown", async () => {
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    shutdown!();
    await vi.waitFor(() => expect(vi.getTimerCount()).toBe(0));
  });
});
