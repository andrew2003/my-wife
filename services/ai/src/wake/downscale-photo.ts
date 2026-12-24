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

/** One decode at a time, whoever calls. */
let queue: Promise<unknown> = Promise.resolve();

async function shrink(image: Buffer): Promise<Buffer | null> {
  try {
    // Loaded on first use: the library costs memory that a usual photo does not need.
    const { default: sharp } = await import("sharp");
    sharp.cache(false);
    sharp.concurrency(1);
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
  } catch {
    // The text of a decoder error could describe the photo, so it is dropped.
    return null;
  }
}

/**
 * The photo as a smaller JPEG, or null when it cannot be decoded within the bounds. The caller
 * wipes the result like the photo itself.
 */
export function downscalePhoto(image: Buffer): Promise<Buffer | null> {
  const result = queue.then(() => shrink(image));
  queue = result;
  return result;
}
