import { defaultChatRequestApplicationDependencies } from "./chat-request-dependencies.js";
import { prepareChatRequest } from "./chat-request-preparation.js";
import { streamChatRequest } from "./chat-request-stream.js";
import type {
  ChatRequestApplicationDependencies,
  ChatRequestApplicationInput,
  ChatRequestApplicationResult,
} from "./chat-request-contracts.js";

export type {
  ChatApplicationEvent,
  ChatRequestApplicationDependencies,
  ChatRequestApplicationInput,
  ChatRequestApplicationResult,
} from "./chat-request-contracts.js";
export { defaultChatRequestApplicationDependencies } from "./chat-request-dependencies.js";

/** Compatibility facade: prepare one request, then expose its application event stream. */
export class ChatRequestApplicationService {
  constructor(
    private readonly dependencies: ChatRequestApplicationDependencies = (
      defaultChatRequestApplicationDependencies
    ),
  ) {}

  async handle(input: ChatRequestApplicationInput): Promise<ChatRequestApplicationResult> {
    const prepared = await prepareChatRequest(input, this.dependencies);
    if (prepared.kind !== "prepared") return prepared.result;
    return {
      kind: "stream",
      contextId: prepared.value.contextId,
      events: streamChatRequest(prepared.value, this.dependencies),
    };
  }
}
