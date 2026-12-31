import type { FastifyBaseLogger } from "fastify";
import { config } from "../config.js";
import { expireInterruptedChatRuns, type AgentRunRecord } from "../db/agent-runs.js";
import {
  bindFollowupWorkflow, claimApprovalFollowup,
  failFollowup, publishedTurn,
} from "../db/approval-followups.js";
import { getPendingAction } from "../db/workflows.js";
import { logOperationalEvent } from "../lib/logging.js";
import { followupPolicy, followupScope } from "./chat-followup-policy.js";
import type { ChatRequestApplicationDependencies, PreparedChatRequest } from "./chat-request-contracts.js";
import { defaultChatRequestApplicationDependencies } from "./chat-request-dependencies.js";
import { startChatRunHeartbeat, streamChatRequest } from "./chat-request-stream.js";
import { chatGuide } from "./guide-context.js";
import { followupSelection } from "./model-policy.js";
import { appendPendingActionResolutionMessage, recoverPublicationReceipts, terminalReceiptText } from "./pending-action-history.js";

type Dependencies = ChatRequestApplicationDependencies & {
  selectRecipient: typeof followupSelection;
  loadGuide: typeof chatGuide;
};
const defaults: Dependencies = {
  ...defaultChatRequestApplicationDependencies, selectRecipient: followupSelection, loadGuide: chatGuide,
};

async function prepareFollowup(
  run: AgentRunRecord, logger: FastifyBaseLogger, deps: Dependencies,
): Promise<PreparedChatRequest | null> {
  const { conversation_id: contextId, request_id: requestId, triggering_action_id: id } = run;
  if (config.demo || !requestId || !id || !run.triggering_message_id || !run.prompt_version) return null;
  const action = await getPendingAction(id);
  const userId = action?.claimed_by_user_id;
  const commit = action?.result_receipt?.commit_sha;
  if (!action || !userId || action.state !== "applied" || action.action_type !== "change_set"
    || action.conversation_id !== contextId || action.reconciliation_required_at
    || action.result_receipt?.status !== "published" || typeof commit !== "string"
    || !/^[0-9a-f]{40}$/.test(commit) || commit === action.base_head_sha) return null;

  // The host may have stopped between the durable outcome and its UI receipt.
  // Materialize the same receipt as the confirmation route, exactly once.
  await appendPendingActionResolutionMessage({ action, text: terminalReceiptText(action) });
  const parent = await publishedTurn(action, run);
  const parsed = followupPolicy.safeParse(parent?.metadata.followup);
  if (!parent?.answer || parent.metadata.source !== "chat" || !parsed.success) return null;
  const policy = parsed.data;
  const [workspace, conversation] = await Promise.all([
    deps.requireOwnerWorkspace(userId), deps.getConversation(contextId),
  ]);
  if (workspace.id !== action.workspace_id || conversation?.user_id !== userId
    || conversation.workspace_id !== workspace.id) return null;
  const storage = await deps.resolveWorkspaceStorage(workspace, { userId, requestId, logger, conversationId: contextId });
  if (!storage || storage.kind === "ephemeral" || !storage.ledger.management_id
    || followupScope(conversation, storage) !== policy.scope) return null;

  const window = await deps.loadContextWindow(contextId);
  const trigger = [...window.messages].reverse().find(row => row.role === "user");
  const preview = window.messages.find(row => row.id === parent.answer);
  const receipt = window.messages.at(-1);
  if (!trigger?.content?.trim() || trigger.id !== run.triggering_message_id || trigger.source !== "user"
    || !preview || preview.sequence <= trigger.sequence || !preview.blocks.some(block =>
      block.type === "pending_action_summary" && block.pending_action.id === id)
    || receipt?.source !== "pending_action_resolution" || receipt.sequence <= preview.sequence
    || !receipt.blocks.some(block => block.type === "pending_action_summary" && block.pending_action.id === id
      && block.pending_action.state === "applied")) return null;

  const selection = await deps.selectRecipient(userId, contextId, policy.recipient);
  if (!selection || selection.workspaceId !== workspace.id || selection.userId !== userId) return null;
  const guide = policy.guide
    ? await deps.loadGuide(userId, requestId, policy.recipient, policy.guide, contextId) : undefined;
  if (policy.guide && (!guide || guide.status.head_sha !== commit)) return null;
  const { messages, manifest } = await deps.assembleConversationContext({
    ...window, conversationId: contextId, trigger: "", model: selection.model, promptVersion: run.prompt_version,
  });
  const range = manifest.included_message_range as { from_sequence?: number } | null;
  if (!range?.from_sequence || range.from_sequence > trigger.sequence
    || [...messages].reverse().find(row => row.role === "user")?.content !== trigger.content.trim()) return null;

  // Acquire fresh read credentials. A subsequent write can only produce a
  // separate proposal under a new workflow and requires a separate decision.
  const repo = await storage.acquireRepository();
  if (!repo || !await storage.isLedgerCurrent?.()) return null;
  const workflow = await deps.createWorkflow({
    conversationId: contextId, workspaceId: workspace.id, protocolMode: "pending_action", createdByRunId: run.id,
    metadata: { request_id: requestId, source: "chat", followup: policy },
  });
  const bound = await bindFollowupWorkflow(run.id, workflow.id, {
    ...(config.standalone ? {} : manifest), trigger_action_id: action.id, trigger_message_id: trigger.id,
  });
  if (!bound) return null;
  return {
    run: bound, conversation, contextId, providedContextId: true, selection, priorForAgent: messages,
    message: trigger.content, uploadedFiles: [], repo, ledger: storage.ledger, workspace, workflow,
    isLedgerCurrent: storage.isLedgerCurrent, resumeAfterPublication: { commit_sha: commit },
    input: { userId, contextId, requestId, guide, message: trigger.content, asOf: policy.as_of,
      allowToolDetails: config.standalone && config.retainToolDetails,
      incrementalHistory: true, logger, logContext: { request_id: requestId } },
  };
}

// A healthy worker heartbeat does not imply progress upstream. Limit one
// background turn to the personal relay's five-minute chat grant, including
// a stream that keeps sending comments without a terminal answer.
const RUN_TIMEOUT_MS = 300_000;

export async function processNextFollowup(
  logger: FastifyBaseLogger, deps: Dependencies = defaults, shutdown?: AbortSignal, timeoutMs = RUN_TIMEOUT_MS,
) {
  if (shutdown?.aborted) return false;
  const run = await claimApprovalFollowup();
  if (!run) return false;
  const deadline = AbortSignal.timeout(timeoutMs);
  const signal = shutdown ? AbortSignal.any([shutdown, deadline]) : deadline;
  const stop = startChatRunHeartbeat(run.id, () => {
    logOperationalEvent(logger, "warn", "chat.followup.heartbeat_failed", { agent_run_id: run.id });
  });
  let started = false;
  try {
    const prepared = await prepareFollowup(run, logger, deps);
    if (!prepared || signal.aborted) {
      await failFollowup(run.id, true);
      return true;
    }
    started = true;
    // The usual stream consumer persists activities, the validated answer,
    // new previews, and usage. There is no browser awaiting an SSE projection.
    for await (const _event of streamChatRequest(prepared, {
      ...deps,
      // Only a new standalone preview needs the full authorized group to
      // associate its private tool history with the newly created workflow.
      buildRunEvents: async input => prepared.input.allowToolDetails && input.run.phase === "preview_completed"
        ? deps.buildRunEvents(input) : [],
      dispatchChat: (request, context) => deps.dispatchChat(request, context, signal),
    })) {
      // Drain through the terminal snapshot even if every browser has closed.
    }
  } catch {
    await failFollowup(run.id, !started);
    logOperationalEvent(logger, "warn", "chat.followup.unavailable", {
      agent_run_id: run.id, request_id: run.request_id, reason: started ? "dispatch" : "preparation",
    });
  } finally {
    stop();
  }
  return true;
}

// Wake on the winning POST for low latency. The periodic sweep recovers
// queued work even if that response was lost. A running job is never retried.
export function createFollowupWorker(logger: FastifyBaseLogger, timeoutMs = RUN_TIMEOUT_MS) {
  const workers = new Set<Promise<void>>();
  let shutdown = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  let sweeping: Promise<void> | undefined;
  const wake = () => {
    if (!timer || workers.size >= 4) return;
    const work = (async () => {
      while (timer && await processNextFollowup(logger, defaults, shutdown.signal, timeoutMs)) { /* drain */ }
    })().catch(() => logOperationalEvent(logger, "warn", "chat.followup.queue_unavailable"))
      .finally(() => workers.delete(work));
    workers.add(work);
  };
  const sweep = () => {
    sweeping ??= Promise.all([expireInterruptedChatRuns(), recoverPublicationReceipts()]).then(() => {})
      .catch(() => logOperationalEvent(logger, "warn", "chat.followup.sweep_failed"))
      .finally(() => { sweeping = undefined; });
    wake();
  };
  return {
    wake,
    start() {
      if (config.demo || timer) return;
      if (shutdown.signal.aborted) shutdown = new AbortController();
      timer = setInterval(sweep, 30_000);
      timer.unref();
      sweep();
    },
    async stop() {
      clearInterval(timer);
      timer = undefined;
      shutdown.abort();
      await Promise.allSettled([...workers, sweeping]);
    },
  };
}
