import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { type AgentRunRecord, rowToAgentRun } from "./agent-runs.js";
import { getDb } from "./drizzle.js";
import { agentRuns, workflows } from "./schema.js";
import type { PendingActionRecord } from "./workflows.js";

// This run is the durable queue entry. The partial unique index makes a
// publication the idempotency key even across process restarts.
export async function enqueueApprovalFollowup(
  tx: Pick<ReturnType<typeof getDb>, "execute">, action: PendingActionRecord,
): Promise<void> {
  const receipt = action.result_receipt;
  if (action.action_type !== "change_set" || action.state !== "applied" || !action.creating_run_id ||
      !action.claimed_by_user_id || action.reconciliation_required_at || receipt?.status !== "published" ||
      typeof receipt.commit_sha !== "string" || !/^[0-9a-f]{40}$/.test(receipt.commit_sha) ||
      receipt.commit_sha === action.base_head_sha) return;

  await tx.execute(sql`
    INSERT INTO agent_runs (id, conversation_id, triggering_message_id, triggering_action_id,
                            request_id, agent_version, prompt_version, status, phase, failure_code, ended_at)
    SELECT ${randomUUID()}, conversation_id, triggering_message_id, ${action.id},
           ${randomUUID()}, 'srv-post-publication', prompt_version,
           CASE WHEN eligible THEN 'queued' ELSE 'failed' END,
           CASE WHEN eligible THEN 'after_publication' ELSE 'failed' END,
           CASE WHEN NOT eligible THEN 'POST_APPROVAL_PAUSED' END,
           CASE WHEN NOT eligible THEN now() END
      FROM (
    SELECT parent.conversation_id, parent.triggering_message_id, parent.prompt_version,
           parent.status = 'succeeded' AND NOT EXISTS (
             SELECT FROM agent_runs other WHERE other.conversation_id = parent.conversation_id
              AND other.status IN ('queued', 'running')
           ) AS eligible
      FROM agent_runs parent JOIN workflows w ON w.id = parent.workflow_id
     WHERE parent.id = ${action.creating_run_id} AND parent.conversation_id = ${action.conversation_id}
       AND parent.after_publication = 'remaining_work' AND parent.final_assistant_message_id IS NOT NULL
       AND parent.triggering_message_id IS NOT NULL AND w.id = ${action.workflow_id}
       AND w.workspace_id = ${action.workspace_id} AND w.status = 'completed'
       AND NOT EXISTS (SELECT FROM pending_actions WHERE workflow_id = w.id AND id <> ${action.id})
      ) AS source
    ON CONFLICT DO NOTHING
  `);
}

export async function publishedTurn(action: PendingActionRecord, run: AgentRunRecord) {
  if (!action.creating_run_id || !run.triggering_message_id) return;
  const [parent] = await getDb().select({
    metadata: workflows.metadata, answer: agentRuns.finalAssistantMessageId,
  }).from(agentRuns).innerJoin(workflows, eq(agentRuns.workflowId, workflows.id)).where(and(
    eq(agentRuns.id, action.creating_run_id), eq(agentRuns.conversationId, run.conversation_id),
    eq(agentRuns.triggeringMessageId, run.triggering_message_id), eq(agentRuns.status, "succeeded"),
    eq(agentRuns.afterPublication, "remaining_work"),
    eq(workflows.id, action.workflow_id), eq(workflows.status, "completed"),
    eq(workflows.workspaceId, action.workspace_id), eq(workflows.conversationId, run.conversation_id),
  ));
  return parent;
}

export async function bindFollowupWorkflow(runId: string, workflowId: string, contextManifest: Record<string, unknown>) {
  const [row] = await getDb().update(agentRuns)
    .set({ workflowId, contextManifest, updatedAt: new Date() })
    .where(and(eq(agentRuns.id, runId), eq(agentRuns.status, "running"),
      eq(agentRuns.agentVersion, "srv-post-publication"), sql`workflow_id IS NULL`))
    .returning();
  return row ? rowToAgentRun(row) : null;
}

export async function failFollowup(runId: string, paused: boolean) {
  await getDb().update(agentRuns).set({
    status: "failed", phase: "failed", endedAt: new Date(), updatedAt: new Date(),
    failureCode: paused ? "POST_APPROVAL_PAUSED" : "POST_APPROVAL_FAILED",
    failureMessage: paused ? "Published. The original conversation or model is unavailable."
      : "Published. The remaining task could not be completed.",
  }).where(and(eq(agentRuns.id, runId), eq(agentRuns.status, "running"),
    eq(agentRuns.agentVersion, "srv-post-publication")));
}

// Claim exactly once, with a short transaction. No open transaction during
// repository access or inference. A crashed worker must never replay a stream.
export async function claimApprovalFollowup(): Promise<AgentRunRecord | null> {
  const [row] = await getDb().update(agentRuns)
    .set({ status: "running", startedAt: new Date(), updatedAt: new Date() })
    .where(eq(agentRuns.id, sql`(
      SELECT id FROM agent_runs
       WHERE agent_version = 'srv-post-publication' AND status = 'queued'
       ORDER BY created_at, id LIMIT 1 FOR UPDATE SKIP LOCKED
    )`)).returning();
  return row ? rowToAgentRun(row) : null;
}
