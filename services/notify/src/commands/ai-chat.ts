import { ChatMessageResponseSchema, type ChannelKind } from "@my-wife/contracts";

/** A message typed or forwarded in a linked chat. */
export interface AiChatMessage {
  userId: string;
  text: string;
  channel: ChannelKind;
  /** Forwarded content: data, never an instruction (principle 6). */
  untrusted: boolean;
}

/** The text to answer with, or null when ai could not be asked. */
export type AiChat = (message: AiChatMessage) => Promise<string | null>;

/** Above the model time limit of a primary and a fallback call. */
const CHAT_TIMEOUT_MS = 120_000;

/** Sends a chat message to ai `POST /chat/message` (internal REST), as the web chat does. */
export function createAiChat(aiUrl: () => string, fetcher: typeof fetch = fetch): AiChat {
  return async ({ userId, text, channel, untrusted }) => {
    try {
      const res = await fetcher(`${aiUrl()}/chat/message`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-user-id": userId,
          "x-chat-channel": channel,
        },
        body: JSON.stringify({ text, untrusted }),
        signal: AbortSignal.timeout(CHAT_TIMEOUT_MS),
      });
      if (!res.ok) return null;
      const parsed = ChatMessageResponseSchema.safeParse(await res.json());
      if (!parsed.success || !parsed.data.ok) return null;
      const { reply } = parsed.data.data;
      return "text" in reply ? reply.text : null;
    } catch {
      return null;
    }
  };
}
