import { randomBytes } from "node:crypto";
import sharp, { type Sharp } from "sharp";
import { describe, expect, it, vi } from "vitest";
import { loadConfig } from "@my-wife/config";
import { createApp } from "../src/index";
import { ProviderVisionModel } from "../src/wake";

const config = loadConfig({
  SESSION_SECRET: "x".repeat(32),
  LOG_LEVEL: "silent",
  UI_LANGUAGE: "en",
});
const MIB = 1024 * 1024;
/** Anthropic's limit on the base64 text of one image, and the largest file notify takes. */
const PROVIDER_MAX_BASE64 = 10 * MIB;
const NOTIFY_MAX_BYTES = 10 * MIB;

async function setup(grade = "pass", loadSharp?: () => Promise<typeof sharp>) {
  const sent: string[] = [];
  const vision = new ProviderVisionModel({
    ...(loadSharp ? { loadSharp } : {}),
    resolveKey: async () => ({ provider: "anthropic", apiKey: "test-key", model: "m" }) as never,
    listModels: async () => ["claude-sonnet-5"],
    fetchFn: (async (_url: string, init: RequestInit) => {
      sent.push(await new Response(init.body).text());
      return new Response(
        JSON.stringify({ content: [{ type: "text", text: `{"grade":"${grade}"}` }] }),
      );
    }) as typeof fetch,
  });
  const app = await createApp(config, {
    readSettings: async () => ({}),
    visionModel: vision,
    hasWakePhotoConsent: async () => true,
    publish: async () => {},
  });
  const res = await app.inject({
    method: "POST",
    url: "/wake/challenges",
    headers: { "x-user-id": "u1" },
    payload: {},
  });
  const id = res.json().data.challengeId as string;
  const send = (image: Buffer) =>
    app.inject({
      method: "POST",
      url: `/wake/challenges/${id}/photo`,
      headers: { "x-user-id": "u1" },
      payload: { imageBase64: image.toString("base64") },
    });
  /** The image the provider was given in the one call made. */
  const sentImage = () => {
    expect(sent).toHaveLength(1);
    const body = JSON.parse(sent[0]!) as {
      messages: { content: { source?: { data: string; media_type: string } }[] }[];
    };
    return body.messages[0]!.content.find((part) => part.source)!.source!;
  };
  const warn = vi.spyOn(app.log, "warn");
  return { send, sent, sentImage, warn };
}

/** Noise does not compress, so the file size follows the pixel count. */
const noise = (width: number, height: number): Sharp =>
  sharp(randomBytes(width * height * 3), { raw: { width, height, channels: 3 } });

async function expectOverLimit(image: Buffer) {
  expect(Math.ceil(image.length / 3) * 4).toBeGreaterThan(PROVIDER_MAX_BASE64);
  expect(image.length).toBeLessThanOrEqual(NOTIFY_MAX_BYTES);
}

/** A file of an oversize photo's weight: bytes after the end of the image are ignored by decoders. */
const padded = (image: Buffer) =>
  Buffer.concat([image, Buffer.alloc(Math.max(0, 8 * MIB - image.length))]);

const flat = (width: number, height: number) =>
  sharp({ create: { width, height, channels: 3, background: "#808080" } });

describe("a photo over the provider's limit that can be downscaled", () => {
  it.each([
    ["JPEG", () => noise(2200, 1760).jpeg({ quality: 97, chromaSubsampling: "4:4:4" })],
    ["PNG", () => noise(1900, 1500).png()],
    ["WebP", () => noise(2000, 1500).webp({ lossless: true })],
  ])("grades a %s", async (_type, make) => {
    const image = await make().toBuffer();
    await expectOverLimit(image);
    const { send, sentImage } = await setup();
    const res = await send(image);
    expect(res.statusCode).toBe(200);
    expect(res.json().data.grade).toBe("pass");
    const source = sentImage();
    expect(source.media_type).toBe("image/jpeg");
    expect(source.data.length).toBeLessThanOrEqual(PROVIDER_MAX_BASE64);
    const meta = await sharp(Buffer.from(source.data, "base64")).metadata();
    expect(Math.max(meta.width, meta.height)).toBeLessThanOrEqual(2048);
  });

  it("turns the photo upright and drops its metadata", async () => {
    const image = padded(await flat(3000, 2000).jpeg().withMetadata({ orientation: 6 }).toBuffer());
    const { send, sentImage } = await setup();
    expect((await send(image)).statusCode).toBe(200);
    const meta = await sharp(Buffer.from(sentImage().data, "base64")).metadata();
    expect(meta.height).toBeGreaterThan(meta.width);
    expect(meta.exif).toBeUndefined();
  });
});

describe("a photo over the provider's limit that cannot be downscaled", () => {
  const corrupt = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), randomBytes(8 * MIB)]);
  it.each([
    ["corrupt", async () => corrupt],
    [
      "cut off",
      async () => (await noise(4000, 3000).jpeg({ quality: 97 }).toBuffer()).subarray(0, 8 * MIB),
    ],
    ["of too many pixels", async () => padded(await flat(9000, 6000).jpeg().toBuffer())],
    [
      "progressive and large",
      async () => padded(await flat(5000, 4000).jpeg({ progressive: true }).toBuffer()),
    ],
    [
      "an interlaced PNG",
      async () => padded(await flat(2000, 1500).png({ progressive: true }).toBuffer()),
    ],
    ["a large PNG", async () => padded(await flat(5000, 3000).png().toBuffer())],
    ["a large WebP", async () => padded(await flat(6000, 5000).webp().toBuffer())],
  ])("is refused as too large when %s", async (_name, make) => {
    const { send, sent } = await setup();
    const res = await send(await make());
    expect(res.statusCode).toBe(413);
    expect(res.json()).toEqual({ ok: false, error: "photo_too_large" });
    expect(sent).toEqual([]);
  });
});

/** The library, failing with `message` at the last step of the pipeline. */
function failingSharp(message: string): typeof sharp {
  const pipeline = {
    metadata: async () => ({ format: "jpeg", width: 100, height: 100 }),
    autoOrient: () => pipeline,
    resize: () => pipeline,
    flatten: () => pipeline,
    jpeg: () => pipeline,
    timeout: () => pipeline,
    toBuffer: async () => {
      throw new Error(message);
    },
  };
  return Object.assign(() => pipeline, {
    cache: () => {},
    concurrency: () => {},
  }) as unknown as typeof sharp;
}

const oversize = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(8 * MIB)]);

describe("a downscale that fails for a reason on our side", () => {
  it("is a grading failure and logs downscale_unavailable", async () => {
    const { send, sent, warn } = await setup("pass", async () => {
      throw new Error("Could not load the sharp module");
    });
    const res = await send(oversize);
    expect(res.statusCode).toBe(502);
    expect(res.json()).toEqual({ ok: false, error: "grading_failed" });
    expect(sent).toEqual([]);
    expect(warn.mock.calls).toEqual([
      [{ challengeId: expect.any(String), code: "downscale_unavailable" }, expect.any(String)],
    ]);
  });
});

describe("a downscale that the photo itself can make fail", () => {
  // Never a grading failure, which would excuse the morning.
  it.each([
    ["downscale_timeout", "timeout: 40% complete"],
    ["downscale_out_of_memory", "out of memory --- size == 9MB"],
    ["downscale_out_of_memory", "Insufficient memory (case 4)"],
  ])("is refused as too large and logs %s", async (code, message) => {
    const { send, sent, warn } = await setup("pass", async () => failingSharp(message));
    const res = await send(oversize);
    expect(res.statusCode).toBe(413);
    expect(res.json()).toEqual({ ok: false, error: "photo_too_large" });
    expect(sent).toEqual([]);
    expect(warn.mock.calls).toEqual([
      [{ challengeId: expect.any(String), code }, expect.any(String)],
    ]);
  });
  it("logs nothing but the fixed code", async () => {
    const { send, warn } = await setup("pass", async () => failingSharp("out of memory: secret"));
    await send(oversize);
    expect(JSON.stringify(warn.mock.calls)).not.toContain("secret");
  });

  it("does not stop the next downscale", async () => {
    let calls = 0;
    const { send } = await setup("pass", async () =>
      calls++ === 0 ? failingSharp("timeout: 40% complete") : sharp,
    );
    const image = padded(await flat(3000, 2000).jpeg().toBuffer());
    expect((await send(image)).statusCode).toBe(413);
    expect((await send(image)).statusCode).toBe(200);
  });
});

describe("memory of a downscale while other uploads are held", () => {
  it("collects the finished uploads before the decode", async () => {
    const steps: string[] = [];
    const { send } = await setup(
      "pass",
      async () =>
        Object.assign(
          (...args: Parameters<typeof sharp>) => {
            steps.push("decode");
            return sharp(...args);
          },
          { cache: sharp.cache, concurrency: sharp.concurrency },
        ) as typeof sharp,
    );
    const image = padded(await flat(3000, 2000).jpeg().toBuffer());
    vi.stubGlobal("gc", () => steps.push("collect"));
    try {
      expect((await send(image)).statusCode).toBe(200);
    } finally {
      vi.unstubAllGlobals();
    }
    expect(steps).toEqual(["collect", "decode"]);
  });
});
