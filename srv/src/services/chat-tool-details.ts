import { config } from "../config.js";
import { demoBinding } from "./demo-binding.js";
import type { AgentChunk } from "./agent.js";
import type { PreparedChatRequest } from "./chat-request-contracts.js";
import { maxDetailBytes, maxToolBytes, maxToolCalls, projectToolDetail, type ToolDetail } from "./tool-detail-contract.js";

export function chatToolDetails(prepared: PreparedChatRequest): ChatToolDetails | undefined {
  const { input, conversation, contextId, workspace, workflow, run, selection } = prepared;
  if (!input.allowToolDetails || !selection || !prepared.isLedgerCurrent || !config.ledgerRuntimeSecret
    || config.demo || demoBinding.getStore()
    || workspace.storage_kind !== (config.standalone ? "standalone" : "github")
    || config.standalone !== Boolean(selection.binding)
    || workspace.id !== selection.workspaceId || selection.userId !== input.userId
    || conversation.id !== contextId || conversation.user_id !== input.userId || conversation.workspace_id !== workspace.id
    || workflow.conversation_id !== contextId || workflow.workspace_id !== workspace.id
    || run.conversation_id !== contextId || run.workflow_id !== workflow.id || run.status !== "running") return;
  return new ChatToolDetails(run.id);
}

// A public name is not an invocation identifier. Match both activities by
// their original run-local sequence, once, even for interleaved calls.
export class ChatToolDetails {
  private readonly activities = new Map<number, string>();
  private lastSequence = 0;
  private bytes = 2;
  private approval?: ToolDetail;
  private suggestion?: ToolDetail;
  readonly calls: ToolDetail[] = [];

  constructor(private readonly runId: string) {}

  observe(chunk: AgentChunk): void {
    const { run_id, sequence, state, task_id } = chunk;
    if (run_id !== this.runId || chunk.category !== "tool" || chunk.phase !== "execution"
      || typeof task_id !== "string" || task_id.length > 80 || !task_id.startsWith("tool_")
      || !sequence || !Number.isInteger(sequence)
      || sequence <= this.lastSequence || sequence > 2147483647 || this.activities.size >= maxToolCalls * 2
      || (state !== "started" && state !== "completed" && state !== "failed")
      || chunk.visibility !== (state === "failed" ? "timeline" : "details")
      || chunk.event_id !== `${task_id}_${state}_${sequence}`
      || chunk.display_key !== `agent.tool.${task_id.slice(5)}.${state}`) return;
    this.lastSequence = sequence;
    this.activities.set(sequence, `${task_id}.${state}`);
  }

  accept(raw: unknown, hasReview = false, hasGuide = false): ToolDetail | null {
    if (this.calls.length >= maxToolCalls) return null;
    const event = projectToolDetail(raw, this.runId);
    if (!event) return null;
    const { start_sequence: start, end_sequence: end, tool_name: name, outcome } = event;
    if (this.activities.get(start) !== `tool_${name}.started`
      || this.activities.get(end) !== `tool_${name}.${outcome === "failed" ? "failed" : "completed"}`) return null;
    this.activities.delete(start);
    this.activities.delete(end);
    // A Core event by itself cannot establish that the host created a review.
    if (outcome === "approval_required") {
      if (hasReview) this.approval ??= event;
      return null;
    }
    if (outcome === "guide_suggestion") {
      if (hasGuide) this.suggestion ??= event;
      return null;
    }
    return this.append(event);
  }

  finish(workflowId: string | null, validSuggestion: boolean): ToolDetail | null {
    const { approval, suggestion } = this;
    this.approval = this.suggestion = undefined;
    if (approval && workflowId) return this.append({ ...approval, workflow_id: workflowId });
    if (suggestion && validSuggestion) return this.append(suggestion);
    return null;
  }

  private append(event: ToolDetail): ToolDetail | null {
    const size = Buffer.byteLength(JSON.stringify(event));
    if (size > maxDetailBytes || this.bytes + size + 1 > maxToolBytes || this.calls.length >= maxToolCalls) return null;
    this.bytes += size + 1;
    this.calls.push(event);
    return event;
  }
}
