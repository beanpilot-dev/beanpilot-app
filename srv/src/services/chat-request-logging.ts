import { logOperationalEvent } from "../lib/logging.js";
import type { ChatRequestApplicationInput } from "./chat-request-contracts.js";

export function logChatRequest(
  input: ChatRequestApplicationInput,
  level: "info" | "warn" | "error",
  event: string,
  metadata: Record<string, unknown>,
): void {
  logOperationalEvent(input.logger, level, event, {
    ...input.logContext,
    user_id: input.userId,
    ...metadata,
  });
}
