import assert from "node:assert/strict";
import type { FastifyBaseLogger } from "fastify";
import type { PendingActionRecord } from "../src/db/workflows.js";
import {
  PendingActionApplicationService,
  type PendingActionApplicationDependencies,
  type PendingActionApplicationInput,
} from "../src/services/pending-action-application.js";
import {
  batchConfirmResponse,
  confirmActiveBatch,
  type BatchConfirmationDependencies,
} from "../src/services/pending-action-batch.js";
import type { ApplyPendingActionRequest, ApplyPendingActionResponse } from "../src/services/agent.js";

const now = "2026-10-02T00:00:00Z";
const action: PendingActionRecord = {
  id: "action-1", workflow_id: "workflow-1", conversation_id: "conversation-1", workspace_id: "workspace-1",
  repository_id: null, creating_run_id: null, supersedes_action_id: null, action_type: "commit_transaction",
  schema_version: "1", protocol_mode: "pending_action", state: "applying", idempotency_key: "prepare-1",
  resolution_idempotency_key: "resolution-1", claim_id: "opaque-claim-1", claim_attempt: 1,
  claimed_by_user_id: "user-1", opaque_payload: { pending_action_id: "embedded-1", digest: "embedded-digest" },
  payload_digest: "payload-digest", integrity_digest: "integrity-digest", display_summary: {},
  base_head_sha: null, result_receipt: null, failure_code: null, expires_at: now, claimed_at: now,
  lease_expires_at: null, reconciliation_required_at: null, resolved_at: null, created_at: now, updated_at: now,
};

function harness(mode: "single" | "batch", overrides: Partial<PendingActionRecord> = {}) {
  const calls: Array<{ name: string; input?: unknown }> = [];
  const logs: Array<{ level: string; event: unknown }> = [];
  const logger = Object.fromEntries(["debug", "info", "warn", "error"].map((level) => [
    level, (event: unknown) => { logs.push({ level, event }) },
  ])) as unknown as FastifyBaseLogger;
  let response: { ok: boolean; status: number; data?: ApplyPendingActionResponse } = {
    ok: true, status: 200, data: { receipt: { status: "published", commit_sha: "a".repeat(40) } },
  };
  let dispatchError = false;
  let terminalCasFails = false;
  let activityFails = false;
  const current = { ...action, ...overrides };
  const deps: PendingActionApplicationDependencies = {
    markHostedDispatch: async () => true,
    dispatchApplyPendingAction: async (input, context) => {
      calls.push({ name: "dispatch", input: { payload: input, context } });
      if (dispatchError) throw new Error("private upstream error");
      return response;
    },
    releaseClaimBeforePublish: async (input) => {
      calls.push({ name: "release", input });
      if (terminalCasFails) return null;
      return { ...current, state: "active", claim_id: null };
    },
    markClaimReconciliationRequired: async (input) => {
      calls.push({ name: "reconcile", input });
      return current;
    },
    failClaimedPendingAction: async (input) => {
      calls.push({ name: "fail", input });
      return terminalCasFails ? null : { ...current, state: "failed", failure_code: input.failureCode, result_receipt: input.receipt ?? null };
    },
    resolvePendingActionApplied: async (input) => {
      calls.push({ name: "resolve", input });
      return terminalCasFails ? null : { ...current, state: "applied", result_receipt: input.receipt };
    },
    appendPendingActionResolutionMessage: async (input) => {
      calls.push({ name: "history", input });
    },
    recordWorkspaceActivity: async (input) => {
      calls.push({ name: "activity", input });
      if (activityFails) throw new Error("private persistence detail");
    },
  };
  const input: PendingActionApplicationInput = {
    logger, logContext: { request_id: "request-1", method: "POST", path: "/confirm" },
    requestId: "request-1", userId: "user-1", workspaceId: "workspace-1", action: current,
    resolutionIdempotencyKey: "resolution-1", mode,
    storage: {
      kind: "github", repositoryId: "fixture",
      isLedgerCurrent: async () => true,
      ledger: { entry_path: "main.bean", sidecar_main_path: "agent_inc/main.bean", sidecar_write_dir: "agent_inc" },
      acquireRepository: async () => ({ url: "https://example.test/fixture", token: "fixture-token", branch: "main" }),
    },
  };
  return {
    input, calls, logs, service: new PendingActionApplicationService(deps),
    response: (value: typeof response) => { response = value },
    failDispatch: () => { dispatchError = true },
    failTerminalCas: () => { terminalCasFails = true },
    failActivity: () => { activityFails = true },
  };
}

const reviewed = {
  action_type: "change_set",
  opaque_payload: {
    pending_action_id: "embedded-1",
    execution_spec: { runtime_binding: { base_head_sha: "b".repeat(40), branch: "main" } },
  },
};
const receipt = { status: "published", operation_id: "embedded-1", branch: "main", commit_sha: "a".repeat(40) };
for (const data of [
  {}, { status: "ok" }, { status: "ok", receipt: { ...receipt, operation_id: "wrong" } },
  { status: "ok", receipt: { ...receipt, commit_sha: "b".repeat(40) } },
  { status: "ok", receipt: { ...receipt, branch: "wrong" } },
  { status: "ok", receipt, error: { code: "REPO_AUTH_FAILED" } },
]) {
  const h = harness("single", reviewed);
  h.response({ ok: true, status: 200, data });
  assert.equal((await h.service.apply(h.input)).status, "in_progress");
  assert.deepEqual(h.calls.map(call => call.name), ["dispatch", "reconcile"]);
}
{
  const h = harness("single", reviewed);
  h.response({ ok: true, status: 200, data: { status: "ok", receipt: { ...receipt, other: "private" } } });
  const result = await h.service.apply(h.input);
  assert(result.status === "applied");
  assert.deepEqual(result.receipt, receipt);
}

for (const mode of ["single", "batch"] as const) {
  {
    const h = harness(mode);
    const result = await h.service.apply(h.input);
    assert.equal(result.status, "applied");
    assert.deepEqual(h.calls.map((call) => call.name), ["dispatch", "resolve", "history", "activity"]);
    const dispatch = (h.calls[0].input as { payload: ApplyPendingActionRequest }).payload;
    assert.equal(dispatch.pending_action_id, "embedded-1");
    assert.equal(dispatch.repo.branch, "main");
    assert.equal(dispatch.integrity_digest, "integrity-digest");
    assert.deepEqual(dispatch.approval_proof, {
      approved_by: "user-1", approved_at: dispatch.approval_proof!.approved_at,
      approval_id: "request-1", pending_action_id: "embedded-1", payload_digest: "payload-digest",
      integrity_digest: "integrity-digest", host: "beanpilot-srv",
    });
    assert.ok(!Number.isNaN(Date.parse(String(dispatch.approval_proof!.approved_at))));
    const resolved = h.calls[1].input as Record<string, unknown>;
    assert.equal(resolved.claimId, "opaque-claim-1");
    assert.equal(resolved.resolutionIdempotencyKey, "resolution-1");
    assert.equal(Object.hasOwn(resolved, "updateWorkflowStatus"), mode === "batch");
    if (mode === "batch") assert.equal(resolved.updateWorkflowStatus, false);
    assert.equal((h.logs[0].event as Record<string, unknown>).event, mode === "single" ? "pending_action.confirm.dispatch_start" : "pending_action.confirm_all.dispatch_start");
  }
  {
    const h = harness(mode);
    h.input.storage.acquireRepository = async () => null;
    const result = await h.service.apply(h.input);
    assert.ok(result.status === "failed" && result.authorizationDenied);
    assert.equal(result.statusCode, 400);
    assert.deepEqual(h.calls.map((call) => call.name), ["release"]);
  }
  {
    const h = harness(mode, { integrity_digest: null, opaque_payload: {} });
    assert.deepEqual(await h.service.apply(h.input), { status: "failed", statusCode: 409, code: "INTEGRITY_FAILED", message: "Pending action apply failed" });
    assert.deepEqual(h.calls.map((call) => call.name), mode === "batch" ? ["release", "history"] : ["release"]);
    assert.equal((h.calls[0].input as Record<string, unknown>).claimId, "opaque-claim-1");
  }
  {
    const h = harness(mode);
    h.failDispatch();
    const result = await h.service.apply(h.input);
    assert.equal(result.status, "in_progress");
    assert.deepEqual(h.calls.map((call) => call.name), ["dispatch", "reconcile"]);
    assert.equal((h.calls[1].input as Record<string, unknown>).reason, "AGENT_DISPATCH_AMBIGUOUS");
    assert.ok(!JSON.stringify(h.logs).includes("private upstream error"));
  }
  for (const [status, ok, code, expectedCode, statusCode] of [
    [409, false, "CONFLICT", "CONFLICT", 409],
    [200, true, "INVALID PLAN private", "AGENT_APPLY_FAILED", 502],
  ] as const) {
    const h = harness(mode);
    h.response({ ok, status, data: { status: "error", error: { code } } });
    const result = await h.service.apply(h.input);
    assert.equal(result.status, "in_progress");
    assert.equal(result.code, expectedCode);
    assert.equal(result.statusCode, statusCode);
    assert.deepEqual(result.receipt, { status_code: status });
    assert.deepEqual(h.calls.map((call) => call.name), ["dispatch", "reconcile"]);
    assert.equal((h.calls[1].input as Record<string, unknown>).reason, `AGENT_RESPONSE_${expectedCode}`);
  }
  {
    const h = harness(mode);
    h.failTerminalCas();
    assert.deepEqual(await h.service.apply(h.input), {
      status: "in_progress", statusCode: 409, code: "PENDING_ACTION_RECONCILIATION_REQUIRED",
      message: "Pending action publication requires reconciliation",
    });
    assert.deepEqual(h.calls.map((call) => call.name), ["dispatch", "resolve"]);
  }
  for (const code of ["MUTATION_PRECONDITION_FAILED", "INTEGRITY_FAILED", "VALIDATION_FAILED"]) {
    const h = harness(mode);
    h.response({ ok: false, status: 409, data: {
      status: "error", publication_outcome: "not_published", error: { code },
    } });
    const result = await h.service.apply(h.input);
    assert.equal(result.status, "failed");
    assert.equal(result.code, code);
    assert.deepEqual(h.calls.map((call) => call.name), ["dispatch", "fail", "history"]);
    const failure = h.calls[1].input as Record<string, unknown>;
    assert.equal(failure.claimId, "opaque-claim-1");
    assert.deepEqual(failure.receipt, { status: "not_published", failure_code: code });
    assert.equal(Object.hasOwn(failure, "updateWorkflowStatus"), mode === "batch");
  }
  {
    const h = harness(mode);
    h.failTerminalCas();
    h.response({ ok: false, status: 409, data: {
      status: "error", publication_outcome: "not_published", error: { code: "INTEGRITY_FAILED" },
    } });
    assert.equal((await h.service.apply(h.input)).status, "in_progress");
    assert.deepEqual(h.calls.map((call) => call.name), ["dispatch", "fail"]);
  }
}

{
  const h = harness("single", { action_type: "delete_transaction", display_summary: { transaction_ref: "ref-1", revision_fingerprint: "fingerprint-1" } });
  h.response({ ok: true, status: 200, data: { result: { receipt: { status: "published", audit: { pending_action_id: "audit-existing" }, result: { commit_sha: "a".repeat(40) } } } } });
  const result = await h.service.apply(h.input);
  assert.equal(result.status, "applied");
  if (result.status === "applied") assert.deepEqual(result.receipt?.audit, {
    pending_action_id: "audit-existing", action_type: "delete_transaction", deletion_classification: "high_risk_transaction_deletion",
    result: "committed", transaction_ref: "ref-1", revision_fingerprint: "fingerprint-1", commit_sha: "a".repeat(40),
  });
  assert.equal((h.calls.at(-1)!.input as Record<string, unknown>).revision, null);
}
{
  const h = harness("batch", { integrity_digest: null });
  h.response({ ok: true, status: 200, data: { receipt: { status: "ok" } } });
  assert.equal((await h.service.apply(h.input)).status, "applied");
  assert.deepEqual(h.calls.map((call) => call.name), ["dispatch", "resolve", "history"]);
  assert.equal((h.calls[0].input as { payload: ApplyPendingActionRequest }).payload.integrity_digest, "embedded-digest");
}
{
  const h = harness("single");
  h.failActivity();
  assert.equal((await h.service.apply(h.input)).status, "applied");
  assert.ok(!JSON.stringify(h.logs).includes("private persistence detail"));
  assert.equal(h.logs.at(-1)!.level, "warn");
}
{
  const h = harness("single", { claim_id: null, integrity_digest: null, opaque_payload: {} });
  await assert.rejects(() => h.service.apply(h.input), /missing its claim token/);
  assert.equal(h.calls.length, 0);
}

console.log("[pending-action-application] 26 behavioral scenarios passed without database or agent calls.");

const continuePayload = {
  continue_after_approval: true,
  next_intent_summary: " next step ",
  continuation_reason: " after approval ",
  private_marker: 42,
};

function batchAction(id: string, overrides: Partial<PendingActionRecord> = {}): PendingActionRecord {
  return { ...action, id, state: "active", opaque_payload: continuePayload, claim_id: null, ...overrides };
}

function batchHarness(actions: PendingActionRecord[] = [batchAction("a"), batchAction("b")]) {
  const calls: string[] = [];
  const deps: BatchConfirmationDependencies = {
    async appendPendingActionBatchUserReceipts({ actions: active, actionKind }) {
      assert.equal(actionKind, "confirm");
      calls.push("review " + active.map((item) => item.id).join(","));
    },
    async appendPendingActionResolutionMessage({ action }) {
      calls.push("receipt " + action.id);
    },
    async claimPendingAction(input) {
      const { actionId } = input;
      assert.deepEqual(input, {
        actionId, workspaceId: "workspace-1", userId: "user-1", resolutionIdempotencyKey: "gesture",
        ...(actionId === actions[0].id ? { batch: { workflowId: "workflow-1", members: actions.map(a => ({
          id: a.id, payload_digest: a.payload_digest,
        })) } } : {}),
      });
      calls.push("claim " + actionId);
      return { status: "claimed", action: batchAction(actionId, { state: "applying", claim_id: "new-" + actionId }) };
    },
    async failActivePendingAction(input) {
      assert.equal(input.updateWorkflowStatus, false);
      assert.equal(input.failureCode, "UPSTREAM_ACTION_FAILED");
      assert.equal(input.resolutionIdempotencyKey, "gesture");
      calls.push("skip " + input.actionId);
      return batchAction(input.actionId, { state: "failed", failure_code: input.failureCode });
    },
    async setWorkflowTerminalStatus({ workflowId, status }) {
      assert.equal(workflowId, "workflow-1");
      calls.push("terminal " + status);
    },
  };
  const input: Parameters<typeof confirmActiveBatch>[0] = {
    workflowId: "workflow-1", requestId: "request-1", workspaceId: "workspace-1", userId: "user-1",
    resolutionIdempotencyKey: "gesture", actions, members: actions.map(a => ({ id: a.id, payload_digest: a.payload_digest })),
    async apply(action) {
      assert.equal(action.claim_id, "new-" + action.id);
      calls.push("apply " + action.id);
      return { status: "applied", action: { ...action, state: "applied" }, receipt: { id: action.id } };
    },
  };
  return { calls, input, deps };
}

{
  const { input, calls, deps } = batchHarness();
  const batch = await confirmActiveBatch(input, deps);
  assert(batch);
  const { results } = batch;
  assert.deepEqual(calls, ["claim a", "review a,b", "apply a", "claim b", "apply b", "terminal completed"]);
  assert.deepEqual(results.map(r => r.pending_action_id), ["a", "b"]);
  const reply = batchConfirmResponse(results, { request_id: "request-1" });
  assert.equal(reply.status, "ok");
  assert.deepEqual(reply.summary, { total: 2, applied: 2, failed: 0, skipped: 0 });
  assert(!("continuation" in reply));
}
for (const status of ["in_progress", "not_claimable", "already_resolved"] as const) {
  const { input, calls, deps } = batchHarness();
  deps.claimPendingAction = async () => ({
    status, action: batchAction("a", { state: "claimed", resolution_idempotency_key: "gesture" }),
  });
  assert.equal(await confirmActiveBatch(input, deps), null);
  assert.deepEqual(calls, [], "losing a first claim must not alter any sibling");
}
for (const status of ["failed", "in_progress"] as const) {
  const { input, calls, deps } = batchHarness();
  input.apply = async () => ({ status, statusCode: 409, code: "REJECTED", message: "Rejected" });
  const { results } = (await confirmActiveBatch(input, deps))!;
  assert.deepEqual(calls, ["claim a", "review a,b", "skip b", "receipt b", ...(status === "failed" ? ["terminal failed"] : [])]);
  assert.deepEqual(results[0].error, { code: "REJECTED", message: "Rejected", request_id: "request-1" });
  const reply = batchConfirmResponse(results, {});
  assert.equal(reply.status, "partial");
  assert.deepEqual(reply.summary, { total: 2, applied: 0, failed: 1, skipped: 1 });
  assert(!("continuation" in reply));
}
for (const loseClaim of [false, true]) {
  const { input, deps, calls } = batchHarness([batchAction("a"), batchAction("b"), batchAction("c")]);
  const h = harness("batch");
  const acquire = h.input.storage.acquireRepository;
  let valid = true;
  h.input.storage.acquireRepository = async () => valid ? acquire() : null;
  input.apply = async (action) => {
    const result = await h.service.apply({ ...h.input, action });
    valid = false;
    if (loseClaim) h.failTerminalCas();
    return result;
  };
  const batch = await confirmActiveBatch(input, deps);
  assert(batch);
  assert.deepEqual(batch.results.map((item) => item.status), ["applied", loseClaim ? "in_progress" : "failed", "skipped"]);
  assert.equal(batch.authorizationDenied, true);
  assert.equal(batch.results[1].error?.code, loseClaim ? "PENDING_ACTION_RECONCILIATION_REQUIRED" : "REPO_AUTH_FAILED");
  assert(!("continuation" in batch));
  assert.deepEqual(calls, ["claim a", "review a,b,c", "claim b"]);
  assert.deepEqual(h.calls.map((call) => call.name), ["dispatch", "resolve", "history", "activity", "release"]);
  assert.deepEqual(h.calls.at(-1)?.input, {
    actionId: "b", workspaceId: "workspace-1", claimId: "new-b", reason: "REPO_AUTH_FAILED",
  });
}
// The service must not interpret a legacy proposal as a chat instruction.
// Only a single, verified publication can look up the original run's decision.
for (const mode of ["single", "batch"] as const) {
  for (const flag of [true, false, "true", undefined]) {
    const h = harness(mode, { ...reviewed, opaque_payload: {
      ...reviewed.opaque_payload, next_intent_summary: "ignored", continue_after_approval: flag,
    } });
    h.response({ ok: true, status: 200, data: { status: "ok", receipt } });
    assert.equal((await h.service.apply(h.input)).status, "applied");
    const resolution = h.calls.find(call => call.name === "resolve")?.input as Record<string, unknown>;
    assert.equal(resolution.verifiedPublication, mode === "single" ? true : undefined);
    assert.equal(resolution.followup, undefined);
    assert(!JSON.stringify(resolution).includes("ignored"));
  }
}
console.log("[pending-action-batch] Ordered claims, duplicate decisions, partial summaries and follow-up checks passed.");
