/**
 * Makes a wake photo smaller for a provider that refuses it at its size. Memory only: nothing is
 * written to disk or logged, and the result carries no metadata of the photo. These are transport
 * limits, not settings; the memory cost behind them is in ADR 0157.
 */

/** The longer side of the result; far more than a model looks at. */
const MAX_EDGE = 2048;
const JPEG_QUALITY = 85;
/** A baseline JPEG is shrunk while it is decoded, so a phone's largest photo costs little. */
const MAX_JPEG_PIXELS = 50_000_000;
/** Anything else (progressive JPEG, PNG, WebP) costs several bytes per pixel. */
const MAX_OTHER_PIXELS = 13_000_000;
/** notify waits 30 seconds for the grade; the rest of the grading takes up to 26 of them. */
const TIMEOUT_SECONDS = 3;

/** Loads the image library; replaced by tests. */
export type LoadSharp = () => Promise<typeof import("sharp").default>;
const loadLibrary: LoadSharp = async () => (await import("sharp")).default;

export type DownscaleFailureCode =
  "downscale_unavailable" | "downscale_timeout" | "downscale_out_of_memory";

/**
 * The downscale was given up, with a fixed code only. A library that cannot be loaded is our
 * failure. A timeout or a memory error can be caused by the photo itself, so it counts as a photo
 * too large to grade: our failure would excuse the morning.
 */
export class DownscaleError extends Error {
  readonly reason: "photo_too_large" | undefined;

  constructor(readonly code: DownscaleFailureCode) {
    super(code);
    this.reason = code === "downscale_unavailable" ? undefined : "photo_too_large";
  }
}

/**
 * The code for a decoder error worth telling apart, by the wording of sharp and libvips. Any other
 * error means the file could not be decoded.
 */
function limitHit(error: unknown): DownscaleFailureCode | null {
  const text = error instanceof Error ? error.message : "";
  if (/timeout: \d+% complete/.test(text)) return "downscale_timeout";
  if (/out of memory|insufficient memory/i.test(text)) return "downscale_out_of_memory";
  return null;
}

/** One decode at a time, whoever calls. */
let queue: Promise<unknown> = Promise.resolve();

async function shrink(image: Buffer, load: LoadSharp): Promise<Buffer | null> {
  let sharp: Awaited<ReturnType<LoadSharp>>;
  try {
    // Loaded on first use: the library costs memory that a usual photo does not need.
    sharp = await load();
    sharp.cache(false);
    sharp.concurrency(1);
  } catch {
    throw new DownscaleError("downscale_unavailable");
  }
  // Frees what is left of the request body and of earlier uploads before the decode needs room.
  globalThis.gc?.();
  try {
    const input = sharp(image, { limitInputPixels: MAX_JPEG_PIXELS, failOn: "error" });
    const { format, width, height, isProgressive } = await input.metadata();
    // An interlaced PNG may be written to a temporary file while it is decoded.
    if (format === "png" && isProgressive) return null;
    const max = format === "jpeg" && !isProgressive ? MAX_JPEG_PIXELS : MAX_OTHER_PIXELS;
    if (width * height > max) return null;
    return await input
      .autoOrient()
      .resize({ width: MAX_EDGE, height: MAX_EDGE, fit: "inside", withoutEnlargement: true })
      .flatten({ background: "#ffffff" })
      .jpeg({ quality: JPEG_QUALITY })
      .timeout({ seconds: TIMEOUT_SECONDS })
      .toBuffer();
  } catch (error) {
    // The text of a decoder error could describe the photo, so only a fixed code leaves here.
    const code = limitHit(error);
    if (code) throw new DownscaleError(code);
    return null;
  }
}

/**
 * The photo as a smaller JPEG, or null when it cannot be decoded within the bounds. The caller
 * wipes the result like the photo itself. Rejects with `DownscaleError` when it is given up for a reason that is logged.
 */
export function downscalePhoto(image: Buffer, load = loadLibrary): Promise<Buffer | null> {
  const result = queue.then(() => shrink(image, load));
  queue = result.catch(() => null);
  return result;
}
