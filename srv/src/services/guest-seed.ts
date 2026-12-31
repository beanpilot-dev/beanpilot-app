import { config } from "../config.js";
import { createConversation } from "../db/conversations.js";
import { appendConversationMessage, textBlock } from "../db/conversation-messages.js";
import { createPendingAction, createWorkflow, summarizePendingAction } from "../db/workflows.js";
import { appendFinalAssistantMessage } from "../routes/chat-run.js";
import { extractPendingActionChunk } from "../routes/chat-sse.js";

export async function seedGuest(userId: string, workspaceId: string, zh: boolean, requestId: string) {
  const response = await fetch(`${config.agentCoreUrl}/demo/start?workspace_id=${workspaceId}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Request-Id": requestId },
    body: JSON.stringify({ user_id: userId }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) throw new Error("Demo seed failed");
  const prepared = extractPendingActionChunk(await response.json());
  if (!prepared) throw new Error("Demo proposal missing");
  const summary = await createConversation(userId, zh ? "11 月收支盘点" : "November review");
  const trip = await createConversation(
    userId,
    zh ? "旅行垫付 · 演示账本" : "Travel advances · Demo",
    "trip",
  );
  if (!summary || !trip) throw new Error("Demo conversations unavailable");
  const append = (conversationId: string, role: "user" | "assistant", content: string) =>
    appendConversationMessage({ conversationId, role, content, blocks: [textBlock(content)] });
  await append(
    summary.id,
    "user",
    zh ? "11 月比 10 月少存了多少钱？" : "How did November savings compare with October?",
  );
  await append(
    summary.id,
    "assistant",
    zh
      ? "按当时的记录，10 月结余 7,820 元，11 月结余 6,060 元，少了 1,760 元。11 月的旅行支出为 2,460 元，另有 800 元垫付尚未收回。"
      : "At the time of this review, savings fell from CNY 7,820 in October to 6,060 in November. Trip expenses were 2,460 and 800 remained outstanding.",
  );
  await append(
    trip.id,
    "user",
    zh ? "这次旅行，我替朋友垫了多少钱？" : "How much did I cover for my friend?",
  );
  await append(
    trip.id,
    "assistant",
    zh
      ? "住宿垫付 840 元，包车垫付 360 元，合计 1,200 元。朋友已还 400 元，还剩 800 元。"
      : "You advanced CNY 840 for the hotel and 360 for the car. Your friend repaid 400, leaving 800.",
  );
  await append(
    trip.id,
    "user",
    zh
      ? "剩下的 800 元我请客，11 月 30 日转成旅行支出，不要记成还款。"
      : "Treat the remaining CNY 800 as my travel expense on November 30, without a cash repayment.",
  );
  const workflow = await createWorkflow({
    conversationId: trip.id,
    workspaceId,
    protocolMode: "pending_action",
  });
  const { action } = await createPendingAction({
    ...prepared,
    workflowId: workflow.id,
    conversationId: trip.id,
    workspaceId,
  });
  const synthetic = config.demo && config.llmApiKey === "synthetic" && process.env.BEANPILOT_DEMO_FIXTURE === "1";
  const content = zh
    ? "这是虚构的体验账本。确认后只改本次临时副本，刷新页面会还原。请勿输入真实信息。" +
      (synthetic ? "本地试用使用模拟回复，消息不会发送给外部模型。"
        : config.llmApiKey ? "新消息会发给模型服务。" : "当前未连接模型，可查看历史、确认或拒绝这笔变更。")
    : "This is a fictional ledger. Approval affects only this visit. Reload to reset. Avoid personal information. " +
      (synthetic ? "This local trial uses simulated replies. No external model receives messages."
        : config.llmApiKey ? "New messages go to the model provider."
        : "Chat is offline. You can review history and approve or reject this change.");
  await appendFinalAssistantMessage({
    conversationId: trip.id,
    snapshotMessages: [{ role: "assistant", content }],
    requiresUserInput: true,
    pendingActions: [summarizePendingAction(action)],
  });
  return trip.id;
}
