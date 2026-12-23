import type { PhotoGrade } from "@my-wife/contracts";

export interface VisionInput {
  /** Whose photo it is: their own key and model grade it. */
  userId: string;
  /** Raw image bytes. The caller wipes them right after grading; never copy or keep them. */
  image: Buffer;
  /** Locale key of the challenge the photo must show (the model proposes a grade only). */
  challengeKey: string;
  params: Record<string, string | number>;
  /** Takes the tokens a successful call used. */
  onUsage?: (tokens: number) => void;
}

/** Port for the vision-capable model; it proposes a grade and nothing else. */
export interface VisionModel {
  grade(input: VisionInput): Promise<PhotoGrade>;
}

/**
 * Deterministic fake for tests and the demo (the deployed service uses `ProviderVisionModel`): the
 * image text decides. A body starting with `fail` grades `fail`, one
 * starting with `unclear` grades `unclear`, anything else `pass`.
 */
export class FakeVisionModel implements VisionModel {
  async grade(input: VisionInput): Promise<PhotoGrade> {
    const head = input.image.subarray(0, 16).toString("utf8").toLowerCase();
    if (head.startsWith("fail")) return "fail";
    if (head.startsWith("unclear")) return "unclear";
    return "pass";
  }
}

/** Until M4 only the fake model exists; no real vision call and no key storage. */
export function createVisionModel(id: string = "fake"): VisionModel {
  if (id !== "fake") throw new Error(`vision model not available before M4: ${id}`);
  return new FakeVisionModel();
}
