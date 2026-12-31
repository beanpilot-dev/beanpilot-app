import { sql } from "drizzle-orm";
import { v4 as uuid } from "uuid";
import { config } from "../config.js";
import { modelBindingId } from "../services/model-catalog.js";
import type { DeploymentBinding } from "../services/standalone-runtime.js";
import { projectToolDetail, type ToolDetail } from "../services/tool-detail-contract.js";
import { getDb } from "./drizzle.js";
import { rowToAgentRunActivity } from "./agent-runs.js";
import { agentRunActivities } from "./schema.js";

interface ConversationScope {
  userId: string;
  workspaceId: string;
  conversationId: string;
  binding: DeploymentBinding;
}

type RunScope = ConversationScope & { runId: string };

// Resolve the actual run under this owner and the full source tuple in the
// same statement as reading or writing its private data.
function ownedRuns({ userId, workspaceId, binding, conversationId }: ConversationScope) {
  return sql`
    FROM standalone_bindings b
    JOIN workspaces ws ON ws.id=b.workspace_id AND ws.storage_kind='standalone'
    JOIN workspace_members m ON m.workspace_id=b.workspace_id AND m.user_id=b.owner_user_id AND m.role='owner'
    JOIN conversations c ON c.user_id=m.user_id AND c.workspace_id=m.workspace_id
    JOIN agent_runs r ON r.conversation_id=c.id
   WHERE b.owner_user_id=${userId} AND b.workspace_id=${workspaceId}
     AND b.source_id=${binding.source_id} AND b.branch=${binding.branch} AND b.config_version=${binding.config_version}
     AND c.standalone_binding_id=${modelBindingId(binding)} AND c.hosted_binding_id IS NULL
     AND c.id=${conversationId}`;
}

function activeSession(sessionId: string) {
  return sql`EXISTS (SELECT 1 FROM "session" s WHERE s.id=${sessionId} AND s."userId"=c.user_id AND s."expiresAt">NOW())`;
}

function publicActivities(call: ToolDetail) {
  // Construct all fields here. Never copy display text or even nested
  // display_args from a private event into ordinary history.
  const name = call.tool_name;
  const task = "tool_" + name;
  return [call.start_sequence, call.end_sequence].map((sequence, i) => {
    const state = i === 0 ? "started" : call.outcome === "failed" ? "failed" : "completed";
    return {
      id: uuid().replace(/-/g, ""), runId: call.run_id, sequence,
      eventId: `${task}_${state}_${sequence}`, taskIdentifier: task, category: "tool", phase: "execution",
      state, visibility: state === "failed" ? "timeline" : "details", displayKey: `agent.tool.${name}.${state}`,
      displayArgs: i === 0 ? {} : { detail_start_sequence: call.start_sequence },
    };
  });
}

export async function retainToolDetails(scope: RunScope, workflowId: string, calls: ToolDetail[]) {
  if (!config.standalone || !config.retainToolDetails || !calls.length
    || calls.some(call => call.run_id !== scope.runId)) return [];
  return getDb().transaction(async tx => {
    // Rebind takes an exclusive lock before retiring conversations. No late
    // worker can leave private rows behind after the binding changes.
    const saved = await tx.execute(sql`
      WITH authorized AS (SELECT r.id ${ownedRuns(scope)} AND r.id=${scope.runId}
        AND r.workflow_id=${workflowId} AND r.status IN ('succeeded','failed') FOR SHARE OF b)
      INSERT INTO agent_run_tool_details (run_id,details)
      SELECT id,${JSON.stringify(calls)}::json FROM authorized
      ON CONFLICT (run_id) DO NOTHING`);
    if (!saved.rowCount) return [];
    const steps = await tx.insert(agentRunActivities).values(calls.flatMap(publicActivities)).returning();
    return steps.map(rowToAgentRunActivity).sort((a, b) => a.sequence - b.sequence);
  });
}

type StoredToolRun = { id: string; workflow_id: string | null; status: "succeeded" | "failed" };

// Only the requested history page needs a locator. Never fetch the private
// JSON or load every run into the recent-run projection to render old replies.
export async function storedToolRunsForMessages(
  scope: ConversationScope, sessionId: string, assistantIds: string[],
): Promise<Map<string, StoredToolRun>> {
  if (!config.standalone || config.demo || !config.retainToolDetails || !assistantIds.length) return new Map();
  const { rows } = await getDb().execute<StoredToolRun & { message_id: string }>(sql`
    SELECT r.final_assistant_message_id AS message_id, r.id, r.workflow_id, r.status
    ${ownedRuns(scope)} AND ${activeSession(sessionId)}
      AND r.final_assistant_message_id = ANY(${sql.param(assistantIds)}::text[])
      AND r.status IN ('succeeded','failed')
      AND EXISTS (SELECT 1 FROM agent_run_tool_details d WHERE d.run_id=r.id)
      AND (r.workflow_id IS NULL OR EXISTS (SELECT 1 FROM workflows w
        WHERE w.id=r.workflow_id AND w.conversation_id=c.id AND w.workspace_id=c.workspace_id))`);
  return new Map(rows.map(({ message_id, id, workflow_id, status }) => [message_id, { id, workflow_id, status }]));
}

export async function readToolDetails(scope: RunScope, sessionId: string): Promise<ToolDetail[] | null> {
  if (!config.standalone || !config.retainToolDetails) return null;
  const { rows: [row] } = await getDb().execute<{ details: unknown[] | null; review_id: string | null }>(sql`
    SELECT (SELECT d.details FROM agent_run_tool_details d WHERE d.run_id=r.id) AS details,
      CASE WHEN r.status='succeeded' AND EXISTS (
        SELECT 1 FROM workflows w JOIN pending_actions a ON a.workflow_id=w.id
         WHERE w.id=r.workflow_id AND w.conversation_id=c.id AND w.workspace_id=c.workspace_id
           AND a.conversation_id=c.id AND a.workspace_id=c.workspace_id
           AND a.creating_run_id=r.id AND a.action_type='change_set'
      ) THEN r.workflow_id END AS review_id
    ${ownedRuns(scope)} AND r.id=${scope.runId} AND ${activeSession(sessionId)}`);
  if (!row) return null;
  const details: ToolDetail[] = [];
  for (const raw of row.details ?? []) {
    const call = projectToolDetail(raw, scope.runId);
    if (!call) continue;
    if (call.outcome === "approval_required") {
      if (!row.review_id || (raw as ToolDetail).workflow_id !== row.review_id) continue;
      call.workflow_id = row.review_id;
    }
    details.push(call);
  }
  return details.sort((a, b) => a.start_sequence - b.start_sequence);
}
