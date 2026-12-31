import type { AgentRunActivityRecord, AgentRunRecord } from "../db/agent-runs.js";

export function summarizeRun(run: AgentRunRecord, activities: AgentRunActivityRecord[] = []) {
  return {
    id: run.id,
    conversation_id: run.conversation_id,
    workflow_id: run.workflow_id,
    triggering_message_id: run.triggering_message_id,
    triggering_action_id: run.triggering_action_id,
    final_assistant_message_id: run.final_assistant_message_id,
    status: run.status,
    phase: run.phase,
    client_request_id: run.client_request_id,
    request_id: run.request_id,
    context_manifest: run.context_manifest,
    failure_code: run.failure_code,
    failure_message: run.failure_message,
    failure_metadata: run.failure_metadata,
    started_at: run.started_at,
    ended_at: run.ended_at,
    created_at: run.created_at,
    updated_at: run.updated_at,
    activities: activities
      .filter((activity) => activity.visibility === "timeline" || activity.visibility === "details")
      .map(summarizeActivity),
  };
}

export function summarizeActivity(activity: AgentRunActivityRecord) {
  return {
    id: activity.id,
    run_id: activity.run_id,
    event_id: activity.event_id,
    sequence: activity.sequence,
    category: activity.category,
    state: activity.state,
    phase: activity.phase,
    actor: activity.actor,
    task_id: activity.task_identifier,
    visibility: activity.visibility,
    display_key: activity.display_key,
    display_args: activity.display_args,
    safe_detail_summary: activity.safe_detail_summary,
    created_at: activity.created_at,
    updated_at: activity.updated_at,
  };
}

// The terminal projection validates the approval group before its tool can
// be retained. Include the newly committed public steps in both terminal
// frames so a full snapshot cannot overwrite the live trace with an empty one.
export function withToolActivities(
  events: Record<string, unknown>[], runId: string, records: AgentRunActivityRecord[],
) {
  if (!records.length) return events;
  const activities = records.map(summarizeActivity);
  const attach = (row: unknown) => row && typeof row === "object" && "id" in row && row.id === runId
    ? { ...row, activities } : row;
  return events.map(event => ({
    ...event,
    ...("run" in event && { run: attach(event.run) }),
    ...(Array.isArray(event.agent_runs) && { agent_runs: event.agent_runs.map(attach) }),
  }));
}
