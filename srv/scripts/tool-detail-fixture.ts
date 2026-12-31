import type { ToolDetail } from "../src/services/tool-detail-contract.js";

export function toolActivity(run: string, sequence: number, state: "started" | "completed" | "failed", name = "ledger_query") {
  return {
    type: "activity", category: "tool", phase: "execution", run_id: run, sequence, state,
    event_id: `tool_${name}_${state}_${sequence}`, task_id: "tool_" + name,
    display_key: `agent.tool.${name}.${state}`, visibility: state === "failed" ? "timeline" : "details",
  };
}

export function queryDetail(run: string, start = 1, end = 2): ToolDetail {
  return {
    type: "tool_detail", version: 1, run_id: run, start_sequence: start, end_sequence: end,
    tool_name: "ledger_query", outcome: "returned", truncated: false,
    arguments: { bql: "SELECT account, sum(position) AS balance GROUP BY account" },
    result: { status: "ok", count: 1, rows: [{ account: "Assets:FixtureOnly", balance: "1 USD" }] },
  };
}

export function approvalDetail(run: string): ToolDetail {
  return {
    ...queryDetail(run, 3, 4), tool_name: "prepare_change_set", outcome: "approval_required",
    arguments: { operations: [{ op: "insert" }] },
    result: { validation: { status: "validated", operation_count: 1 }, items: [{ type: "insert", kind: "transaction" }] },
  };
}
