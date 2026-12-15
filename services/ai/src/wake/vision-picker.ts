import type { LlmProvider } from "../keys/key-validator";

/**
 * Name hints for models that read images, per provider. The user enters only the API key; code
 * picks the vision role model from the provider's list. Most specific (best) hints come first.
 */
const VISION_HINTS: Record<LlmProvider, RegExp[]> = {
  anthropic: [/sonnet/i, /opus/i, /haiku/i],
  openai: [/^gpt-4o$/i, /^gpt-4o/i, /^gpt-4\.1/i, /^gpt-5/i],
  google: [/gemini.*pro/i, /gemini.*flash/i],
  openrouter: [/sonnet|gpt-4o|gemini/i],
  other: [],
};

const NOT_CHAT = /embed|audio|tts|whisper|moderation|realtime|transcribe|image-/i;

/** Returns the vision-capable model to use, or null when the list has none (button fallback). */
export function pickVisionModel(provider: LlmProvider, models: string[]): string | null {
  const usable = models.filter((m) => !NOT_CHAT.test(m));
  for (const hint of VISION_HINTS[provider]) {
    const found = usable.find((m) => hint.test(m));
    if (found) return found;
  }
  return null;
}
