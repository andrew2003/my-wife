import type { OutboundMessage } from "@my-wife/contracts";
import type { ActionItemService } from "./action-item-service";

/**
 * Hook for a delivered message or question: when it names the action item it is about, stamps
 * `messagedAt` on that item. The sender owns the item, so `sourceService` is the owner.
 */
export function markMessagedOnDelivery(
  service: Pick<ActionItemService, "markMessaged">,
): (userId: string, message: OutboundMessage) => Promise<void> {
  return async (userId, message) => {
    if (!message.actionItem) return;
    await service.markMessaged(userId, {
      ownerService: message.sourceService,
      kind: message.actionItem.kind,
      ref: message.actionItem.ref,
    });
  };
}
