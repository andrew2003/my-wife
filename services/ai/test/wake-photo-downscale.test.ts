import { randomBytes } from "node:crypto";
import sharp, { type Sharp } from "sharp";
import { describe, expect, it } from "vitest";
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

async function setup(grade = "pass") {
  const sent: string[] = [];
  const vision = new ProviderVisionModel({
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
  return { send, sent, sentImage };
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
