/**
 * The body of a model request that carries a file. A large file is sent as a stream that encodes it
 * piece by piece: a JSON string of it, held until the model answers, costs about three times the
 * file and the container (256 MB) reads several at once.
 */

/**
 * From this size on the file is streamed. A file sent as text is held in several copies while the
 * model answers, and as many are read at once as the upload budget lets in.
 */
const STREAM_FROM_BYTES = 64 * 1024;
/** Bytes encoded at a time; a multiple of 3, so the pieces join into one base64 text. */
const CHUNK_BYTES = 48 * 1024;
/** Stands for the file's base64 in the body until it is sent. */
const FILE_MARK = "__file_base64__";

/** The `data` to build the request with; `fileBody` puts the file where it is. */
export function fileData(file: Buffer): string {
  return file.length < STREAM_FROM_BYTES ? file.toString("base64") : FILE_MARK;
}

/** The parts of `fetch`'s init that depend on the body. */
export interface FileBodyInit {
  body: string | ReadableStream<Uint8Array>;
  headers: Record<string, string>;
  /** Required by `fetch` for a streamed body. */
  duplex?: "half";
}

/**
 * For a request built with `fileData(file)`. Returns one fresh init per attempt. The file is read
 * while it is sent, so it must not be wiped before the call has ended.
 */
export function fileBody(request: unknown, file: Buffer): () => FileBodyInit {
  const json = JSON.stringify(request);
  if (file.length < STREAM_FROM_BYTES) return () => ({ body: json, headers: {} });
  const at = json.indexOf(FILE_MARK);
  const head = Buffer.from(json.slice(0, at));
  const tail = Buffer.from(json.slice(at + FILE_MARK.length));
  const length = head.length + Math.ceil(file.length / 3) * 4 + tail.length;
  return () => {
    let offset = 0;
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => controller.enqueue(head),
      pull(controller) {
        if (offset < file.length) {
          const piece = file.toString("base64", offset, offset + CHUNK_BYTES);
          controller.enqueue(Buffer.from(piece, "latin1"));
          offset += CHUNK_BYTES;
          return;
        }
        controller.enqueue(tail);
        controller.close();
      },
    });
    return { body, headers: { "content-length": String(length) }, duplex: "half" };
  };
}
