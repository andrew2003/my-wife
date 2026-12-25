/**
 * How `rules` receives an evidence upload in a container of 256 MB (#1822). The body is never held
 * as JSON text: each `dataBase64` is decoded to bytes while it arrives, and only the small rest is
 * parsed. Only one large upload is held at a time. These are transport limits, not settings.
 */
import { Readable } from "node:stream";
import type { FastifyReply, FastifyRequest, RequestPayload } from "fastify";

/** A body from this size on, or of unknown size, is large. */
const LARGE_FROM_BYTES = 1024 * 1024;
/** Everything in a body except the files: names, types and the typed reason. */
const OUTSIDE_FILES_LIMIT = 256 * 1024;
/** Longest pause inside a body; a stalled sender must not keep the room. */
const IDLE_TIMEOUT_MS = 20_000;
/**
 * How long a large upload waits for the one before it. The wait counts in the time for reading its
 * files, so it is well below that.
 */
export const EVIDENCE_UPLOAD_WAIT_MS = 10_000;

const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const COLON = 0x3a;
const FILE_KEY = "dataBase64";
/** The longest way to write the key: every character as `\uXXXX`. */
const KEY_MAX_BYTES = FILE_KEY.length * 6;

const isSpace = (b: number) => b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d;

export class UploadBodyError extends Error {
  constructor(readonly statusCode: 400 | 408 | 413) {
    super(statusCode === 413 ? "upload too large" : "invalid upload body");
    this.name = "UploadBodyError";
  }
}

/**
 * Decodes base64 strings, one after another, into one buffer of `capacity` bytes, so no file is
 * ever held twice. Each is decoded as `Buffer.from` would.
 */
function base64Arena(capacity: number) {
  let arena: Buffer | undefined;
  let at = 0;
  let start = 0;
  let carry = "";
  let ended = false;
  const decode = (text: string) => {
    arena ??= Buffer.allocUnsafeSlow(capacity);
    at += arena.write(text, at, "base64");
  };
  return {
    begin() {
      start = at;
      carry = "";
      ended = false;
    },
    write(text: string) {
      if (ended) return;
      const padding = text.indexOf("=");
      if (padding >= 0) ended = true;
      const chars =
        carry + (padding < 0 ? text : text.slice(0, padding)).replace(/[^A-Za-z0-9+/_-]+/g, "");
      const whole = chars.length - (chars.length % 4);
      if (whole > 0) decode(chars.slice(0, whole));
      carry = chars.slice(whole);
    },
    end(): Buffer {
      if (carry) decode(carry);
      return arena ? arena.subarray(start, at) : Buffer.alloc(0);
    },
  };
}

const ESCAPES: Record<string, string> = {
  '"': '"',
  "\\": "\\",
  "/": "/",
  b: "\b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
};

/**
 * Splits a JSON body as it arrives: the value of every `dataBase64` key goes to `files` as bytes
 * and is replaced by its index there (an empty string stays empty). The rest is returned as JSON
 * text, which the caller parses, so it also checks the structure of the whole body.
 */
export function createUploadSplitter(bodyBytes: number) {
  const rest: Buffer[] = [];
  let restBytes = 0;
  const files: Buffer[] = [];
  let state: "outside" | "string" | "file" = "outside";
  /** The string just closed, then whether a colon followed it. */
  let key: string | null = null;
  let colon = false;
  let current: Buffer[] = [];
  let currentBytes = 0;
  let escaped = false;
  /** In a file: the characters of an escape read so far, without the backslash. */
  let escape: string | null = null;
  // Base64 takes four characters for three bytes, so the files cannot need more than this.
  const sink = base64Arena(Math.ceil((bodyBytes / 4) * 3));
  let fileChars = 0;

  const keep = (part: Buffer) => {
    restBytes += part.length;
    if (restBytes > OUTSIDE_FILES_LIMIT) throw new UploadBodyError(413);
    rest.push(Buffer.from(part));
  };
  const closeString = () => {
    key = null;
    colon = false;
    if (currentBytes <= KEY_MAX_BYTES) {
      try {
        key = JSON.parse(`"${Buffer.concat(current).toString("utf8")}"`) as string;
      } catch {
        // Not a JSON string; the parser of the rest refuses it.
      }
    }
  };

  /** Reads inside a file string from `i`; returns where it stopped. */
  const readFile = (chunk: Buffer, i: number): number => {
    while (i < chunk.length) {
      if (escape !== null) {
        escape += String.fromCharCode(chunk[i++]!);
        if (escape.startsWith("u")) {
          if (escape.length < 5) continue;
          if (!/^u[0-9a-fA-F]{4}$/.test(escape)) throw new UploadBodyError(400);
          sink.write(String.fromCharCode(Number.parseInt(escape.slice(1), 16)));
        } else {
          const char = ESCAPES[escape];
          if (char === undefined) throw new UploadBodyError(400);
          sink.write(char);
        }
        fileChars += 1;
        escape = null;
        continue;
      }
      let end = i;
      while (end < chunk.length && chunk[end] !== QUOTE && chunk[end] !== BACKSLASH) {
        if (chunk[end]! < 0x20) throw new UploadBodyError(400);
        end += 1;
      }
      if (end > i) {
        sink.write(chunk.toString("latin1", i, end));
        fileChars += end - i;
      }
      if (end === chunk.length) return end;
      i = end + 1;
      if (chunk[end] === BACKSLASH) {
        escape = "";
        continue;
      }
      let index = "";
      if (fileChars > 0) {
        index = String(files.length);
        files.push(sink.end());
      }
      keep(Buffer.from(`${index}"`));
      state = "outside";
      return i;
    }
    return i;
  };

  return {
    write(chunk: Buffer) {
      let i = 0;
      /** Start of the bytes of this chunk not yet copied to the rest. */
      let from = 0;
      while (i < chunk.length) {
        if (state === "file") {
          i = readFile(chunk, i);
          from = i;
          continue;
        }
        const byte = chunk[i]!;
        if (state === "string") {
          if (!escaped && byte === QUOTE) {
            state = "outside";
            closeString();
          } else {
            escaped = !escaped && byte === BACKSLASH;
            currentBytes += 1;
            if (currentBytes <= KEY_MAX_BYTES) current.push(Buffer.from([byte]));
          }
        } else if (byte === QUOTE) {
          if (colon && key === FILE_KEY) {
            keep(chunk.subarray(from, i + 1));
            from = i + 1;
            state = "file";
            sink.begin();
            fileChars = 0;
          } else {
            state = "string";
            current = [];
            currentBytes = 0;
          }
          key = null;
          colon = false;
        } else if (byte === COLON && key !== null && !colon) {
          colon = true;
        } else if (!isSpace(byte)) {
          key = null;
          colon = false;
        }
        i += 1;
      }
      if (state !== "file" && from < chunk.length) keep(chunk.subarray(from));
    },
    end(): { rest: Buffer; files: Buffer[] } {
      return { rest: Buffer.concat(rest), files };
    },
  };
}

/** Reads a whole request body through the splitter. */
function splitBody(payload: RequestPayload, limit: number, declared: number) {
  return new Promise<{ rest: Buffer; files: Buffer[]; received: number }>((resolve, reject) => {
    // Never more than the declared size, or than the limit when none is declared.
    const splitter = createUploadSplitter(Number.isNaN(declared) ? limit : declared);
    let received = 0;
    const settle = () => {
      clearTimeout(idle);
      payload.off("data", onData).off("end", onEnd).off("error", fail).off("close", onClose);
    };
    const fail = (error: Error) => {
      settle();
      // Drained, so that the refusal reaches a sender that is still sending.
      payload.on("error", () => {}).resume();
      reject(error);
    };
    const onData = (chunk: Buffer) => {
      idle.refresh();
      received += chunk.length;
      try {
        if (received > limit) throw new UploadBodyError(413);
        splitter.write(chunk);
      } catch (error) {
        fail(error as Error);
      }
    };
    const onEnd = () => {
      settle();
      resolve({ ...splitter.end(), received });
    };
    const onClose = () => fail(new UploadBodyError(400));
    const idle = setTimeout(() => fail(new UploadBodyError(408)), IDLE_TIMEOUT_MS);
    payload.on("data", onData).on("end", onEnd).on("error", fail).on("close", onClose);
  });
}

/** What the handler gets of one upload. */
export type ReceivedUpload = {
  files: readonly Buffer[];
  /** Time from the start of the request until the body was in, waiting included. */
  elapsedMs: number;
  /** Gives the room back; the handler calls it when it no longer holds the files. */
  release(): void;
};

/**
 * The hooks of the upload route. A large body waits, unread, until the large one before it has been
 * handled, and is answered 503 when no room comes in time. `collect` frees the buffers of that one
 * first, which the runtime does late; it exists only under `--expose-gc` (the Dockerfile).
 */
export function createEvidenceUploads(opts: {
  bodyLimit: number;
  waitMs?: number;
  /** The reply body when no room came in time. */
  busy: object;
  collect?: (() => void) | undefined;
}) {
  const collect = "collect" in opts ? opts.collect : globalThis.gc;
  const waitMs = opts.waitMs ?? EVIDENCE_UPLOAD_WAIT_MS;
  const queue: (() => void)[] = [];
  let taken = false;
  type Entry = { release: () => void; started: boolean; upload?: ReceivedUpload };
  const entries = new WeakMap<FastifyRequest, Entry>();

  const releaser = () => {
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      const next = queue.shift();
      if (next) next();
      else taken = false;
    };
  };
  /** The release function, or null when no room came in time or the caller went away. */
  const room = (reply: FastifyReply): Promise<(() => void) | null> => {
    if (!taken) {
      taken = true;
      return Promise.resolve(releaser());
    }
    return new Promise((resolve) => {
      const giveUp = () => {
        queue.splice(queue.indexOf(admit), 1);
        clearTimeout(timer);
        reply.raw.off("close", giveUp);
        resolve(null);
      };
      const admit = () => {
        clearTimeout(timer);
        reply.raw.off("close", giveUp);
        resolve(releaser());
      };
      const timer = setTimeout(giveUp, waitMs);
      reply.raw.once("close", giveUp);
      queue.push(admit);
    });
  };

  return {
    preParsing: async (req: FastifyRequest, reply: FastifyReply, payload: RequestPayload) => {
      const arrived = performance.now();
      const declared = Number(req.headers["content-length"] ?? Number.NaN);
      // Refused by the framework with 413 before anything is read.
      if (declared > opts.bodyLimit) return payload;
      let release = () => {};
      if (!(declared < LARGE_FROM_BYTES)) {
        const got = await room(reply);
        if (!got) {
          payload.resume();
          return reply.code(503).header("retry-after", "5").send(opts.busy);
        }
        release = got;
        if (collect) {
          // One turn later the finished request before this one is no longer referenced.
          await new Promise((resolve) => setImmediate(resolve));
          collect();
        }
      }
      const entry: Entry = { release, started: false };
      entries.set(req, entry);
      // A request that never reaches its handler gives the room back here.
      reply.raw.once("close", () => {
        if (!entry.started) release();
      });
      try {
        const { rest, files, received } = await splitBody(payload, opts.bodyLimit, declared);
        entry.upload = { files, elapsedMs: performance.now() - arrived, release };
        const body = new Readable({ read() {} }) as Readable & { receivedEncodedLength: number };
        body.receivedEncodedLength = received;
        body.push(rest);
        body.push(null);
        return body;
      } catch (error) {
        release();
        throw error;
      }
    },
    onResponse: async (req: FastifyRequest) => {
      const entry = entries.get(req);
      if (entry && !entry.started) entry.release();
    },
    /** Called by the handler first: from then on only the handler gives the room back. */
    start(req: FastifyRequest): ReceivedUpload {
      const entry = entries.get(req);
      if (!entry?.upload) return { files: [], elapsedMs: 0, release: () => {} };
      entry.started = true;
      return entry.upload;
    },
  };
}
