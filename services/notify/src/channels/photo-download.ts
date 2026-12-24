/**
 * The most of a chat photo that is downloaded: what ai grades (its `WAKE_PHOTO_MAX_BYTES`), so a
 * larger file is never held in this container. A transport limit, not a setting.
 */
export const MAX_PHOTO_BYTES = 10 * 1024 * 1024;

/** The same file is too large every time, unlike other download failures. */
export class PhotoTooLargeError extends Error {
  constructor() {
    super("the photo is over the download cap");
  }
}

/** The body of a photo download, given up on as soon as it is known to pass the cap. */
export async function readPhoto(res: Response): Promise<Uint8Array> {
  if (Number(res.headers.get("content-length") ?? 0) > MAX_PHOTO_BYTES) {
    await res.body?.cancel().catch(() => undefined);
    throw new PhotoTooLargeError();
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    // Leaving the loop early cancels the download.
    for await (const chunk of res.body ?? []) {
      chunks.push(chunk);
      size += chunk.length;
      if (size > MAX_PHOTO_BYTES) throw new PhotoTooLargeError();
    }
    const bytes = new Uint8Array(size);
    let at = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, at);
      at += chunk.length;
    }
    return bytes;
  } finally {
    // Images are not stored: only the returned copy stays.
    for (const chunk of chunks) chunk.fill(0);
  }
}
