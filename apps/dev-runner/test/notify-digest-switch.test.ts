import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { startAll, type Runner } from "../src/runner";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const headers = { "x-user-id": "u1", "content-type": "application/json" };
let runner: Runner;

beforeAll(async () => {
  runner = await startAll(config, { ephemeralPorts: true });
});
afterAll(async () => {
  await runner?.stop();
});

const preview = async () => {
  const res = await fetch(`${runner.urls.notify}/action-items`, { headers });
  return ((await res.json()) as { data: { nextDigest: unknown } }).data.nextDigest;
};

describe("notify reads the user's settings from identity", () => {
  it("hides the next digest preview once the to-handle digest is switched off", async () => {
    const synced = await fetch(`${runner.urls.notify}/action-items`, {
      method: "PUT",
      headers,
      body: JSON.stringify({
        ownerService: "rules",
        items: [
          {
            kind: "penalty_due",
            ownerService: "rules",
            ref: "p1",
            title: { key: "todo.penalty_due", params: {} },
            dueAt: null,
            link: "/penalties",
          },
        ],
      }),
    });
    expect(synced.ok).toBe(true);
    expect(await preview()).not.toBeNull();
    const saved = await fetch(`${runner.urls.identity}/settings`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ key: "notify.todo_digest_enabled", value: false }),
    });
    expect(saved.ok).toBe(true);
    expect(await preview()).toBeNull();
  });
});
