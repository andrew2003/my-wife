import { describe, expect, it } from "vitest";
import { ChatDeliveryError } from "../src/action-items/chat-health";
import { errorDetails } from "../src/action-items/error-details";

describe("errorDetails of a refused chat delivery", () => {
  it("tells what the chat answered and copies no text of the error", () => {
    const cause = new Error("telegram sendMessage answered 403 for bot123:SECRET chat 42");
    const details = errorDetails(new ChatDeliveryError(cause));
    expect(details).toMatchObject({ reason: "Error", source: "telegram", status: 403 });
    expect(JSON.stringify(details)).not.toMatch(/SECRET|42/);
  });

  it("keeps the network code below the refusal", () => {
    const socket = Object.assign(new Error("connect"), { code: "ECONNREFUSED" });
    const cause = new Error("discord send: network error", { cause: socket });
    expect(errorDetails(new ChatDeliveryError(cause))).toMatchObject({
      source: "discord",
      network: true,
      causeCode: "ECONNREFUSED",
    });
  });
});
