import { isDeepStrictEqual } from "node:util";
import type { AgentChunk, ChatRequest } from "./agent.js";

type HistoryRow = { role?: unknown; content?: unknown };

/** Only the last message can represent this turn. An empty approval reply
 * must never fall back to an earlier answer or an intermediate tool call. */
export function lastAssistantContent(messages: object[]): string | null {
  const last: HistoryRow | undefined = messages.at(-1);
  if (last?.role !== "assistant" && last?.role !== "ai") return null;
  return messageContentToString(last.content).trim() || null;
}

function messageContentToString(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => {
    if (typeof part === "string") return part;
    if (part && typeof part === "object" && typeof part.text === "string") return part.text;
    return "";
  }).filter(Boolean).join("\n");
}

function countTriggers(messages: object[], query: string): number {
  let count = 0;
  for (const item of messages as HistoryRow[]) {
    if ((item?.role === "user" || item?.role === "human") && messageContentToString(item.content) === query) {
      count++;
    }
  }
  return count;
}

/** A completed agent snapshot must add the current trigger, even on repeated
 * prompts. Do not rely on a fixed offset because tools can add transient rows. */
export function validatedChatHistory(
  snapshot: AgentChunk | null,
  request: ChatRequest,
  hasApproval: boolean,
): object[] {
  const messages = snapshot?.messages;
  const last: HistoryRow | undefined = Array.isArray(messages) ? messages.at(-1) : undefined;
  if (
    !Array.isArray(messages)
    || (snapshot?.run_id != null && snapshot.run_id !== request.agent_run_id)
    || !messages.every((row) => row && typeof row === "object" && !Array.isArray(row))
    || (request.resume_after_publication
      ? request.query !== null || !request.agent_run_id || snapshot?.run_id !== request.agent_run_id
        || !isDeepStrictEqual(messages.slice(0, -1), request.messages)
      : request.query === null || countTriggers(messages, request.query) <= countTriggers(request.messages, request.query))
    || (last?.role !== "assistant" && last?.role !== "ai")
    || (typeof last.content !== "string" && !Array.isArray(last.content))
    || (!hasApproval && !lastAssistantContent(messages))
  ) {
    throw new Error("Incomplete agent response");
  }
  return messages;
}
