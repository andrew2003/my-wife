/**
 * Puts the MediaPipe files that `next start` serves under /mediapipe/ into public/mediapipe
 * (gitignored): the wasm from the installed package and the face model from a pinned URL.
 * Runs before `next build`.
 */
import { createHash } from "node:crypto";
import { cp, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const MODEL_URL =
  "https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task";
export const MODEL_SHA256 = "64184e229b263107bc2b804c6625db1341ff2bb731874b0bcc2fe6544e0bc9ff";

const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** Downloads the model unless a file with the right hash is already there. */
export async function fetchModel({
  file,
  sha256 = MODEL_SHA256,
  url = MODEL_URL,
  doFetch = fetch,
}) {
  const existing = await readFile(file).catch(() => null);
  if (existing && sha(existing) === sha256) return;
  const response = await doFetch(url);
  if (!response.ok) throw new Error(`model download failed: HTTP ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (sha(bytes) !== sha256) throw new Error("model download failed: SHA-256 does not match");
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(`${file}.part`, bytes);
  await rename(`${file}.part`, file);
}

async function main() {
  const web = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
  const target = path.join(web, "public", "mediapipe");
  await mkdir(target, { recursive: true });
  await cp(path.join(web, "node_modules/@mediapipe/tasks-vision/wasm"), path.join(target, "wasm"), {
    recursive: true,
  });
  await cp(path.join(web, "third-party-notices.txt"), path.join(target, "NOTICE.txt"));
  await fetchModel({ file: path.join(target, "face_landmarker.task") });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
