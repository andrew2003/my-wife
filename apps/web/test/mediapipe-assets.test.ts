import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MODEL_SHA256, MODEL_URL, fetchModel } from "../scripts/fetch-mediapipe.mjs";
import { checkCamera } from "../lib/onboarding-connect";

const BYTES = new TextEncoder().encode("model");
const SHA = createHash("sha256").update(BYTES).digest("hex");
const dirs: string[] = [];
const target = () => {
  const dir = mkdtempSync(path.join(tmpdir(), "mediapipe-"));
  dirs.push(dir);
  return path.join(dir, "face_landmarker.task");
};
const download = () => vi.fn(async () => new Response(BYTES));
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

describe("model download", () => {
  it("pins a versioned URL and a SHA-256", () => {
    expect(MODEL_URL).toMatch(/\/float16\/1\/face_landmarker\.task$/);
    expect(MODEL_SHA256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("writes a file that matches the hash and does not fetch it again", async () => {
    const file = target();
    const doFetch = download();
    await fetchModel({ file, sha256: SHA, doFetch });
    await fetchModel({ file, sha256: SHA, doFetch });
    expect(readFileSync(file, "utf8")).toBe("model");
    expect(doFetch).toHaveBeenCalledTimes(1);
  });

  it("refuses a file that does not match the hash", async () => {
    const file = target();
    await expect(fetchModel({ file, sha256: "0".repeat(64), doFetch: download() })).rejects.toThrow(
      /SHA-256/,
    );
    expect(existsSync(file)).toBe(false);
  });
});

describe("setup step 3 with an analyzer that loads on demand", () => {
  const deps = (analyze: () => Promise<unknown>) => ({
    getUserMedia: async () => ({}) as MediaStream,
    showPreview: async () => ({}),
    analyzer: { analyze },
    now: () => 0,
  });

  it("waits for the frame to be analysed", async () => {
    let done = false;
    const outcome = await checkCamera(
      deps(async () => {
        await new Promise((resolve) => setTimeout(resolve, 1));
        done = true;
      }),
    );
    expect(done).toBe(true);
    expect(outcome.ok).toBe(true);
  });

  it("is not passed when the frame cannot be analysed", async () => {
    const outcome = await checkCamera(deps(async () => Promise.reject(new Error("no model"))));
    expect(outcome.ok).toBe(false);
  });
});
