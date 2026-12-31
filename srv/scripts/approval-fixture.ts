/** Synthetic hosted owner and sealed-action-shaped inputs for disposable PostgreSQL only. */
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import type pg from "pg";
import type { ChatReviewTarget } from "../src/services/approval-preview.js";

export async function seedApprovalOwner(db: pg.Pool, number = 1) {
  const userId = "owner-" + number;
  const workspaceId = "workspace-" + number;
  const repositoryId = "repository-" + number;
  await db.query('INSERT INTO "user" (id,name,email) VALUES ($1,$1,$2)', [userId, userId + "@example.test"]);
  await db.query("INSERT INTO workspaces(id,name,integration_status,management_enabled) VALUES ($1,'Fixture','ready',true)", [workspaceId]);
  await db.query("INSERT INTO workspace_members(id,workspace_id,user_id,role) VALUES ($1,$1,$2,'owner')", [workspaceId, userId]);
  await db.query("INSERT INTO github_identities(id,user_id,github_user_id,login) VALUES ($1,$1,$2,$1)", [userId, 1000 + number]);
  await db.query(`INSERT INTO github_installations(id, workspace_id, installation_id, status, permissions,
    github_account_id, authorized_github_user_id, user_permission, last_check_status, last_checked_at)
    VALUES ($1,$1,$2,'active','{"contents":"write"}',$3,$3,'write','healthy',now())`,
    [workspaceId, 2000 + number, 1000 + number]);
  await db.query(`INSERT INTO github_repositories(id, installation_id, workspace_id, repo_id, full_name, owner, enabled_status, default_branch)
    VALUES ($1,$2,$2,$3,$4,'fixture','enabled','main')`, [repositoryId, workspaceId, 3000 + number, "fixture/" + repositoryId]);
  await db.query(`INSERT INTO workspace_ledger_configs(workspace_id, repository_id, setup_status, validation_status, beancount_entry_path,
    sidecar_main_path, sidecar_write_dir, validated_head_sha, validated_at)
    VALUES ($1,$2,'completed','valid','main.beancount','data/agent_inc/main.beancount','data/agent_inc',repeat('a',40),now())`,
    [workspaceId, repositoryId]);
  const { currentHostedLedger } = await import("../src/db/hosted-ledger.js");
  const current = await currentHostedLedger({ userId });
  assert(current?.ledger.management_id);
  const target: ChatReviewTarget = {
    owner: userId, branch: current.branch, managementId: current.ledger.management_id,
    hosted: { ledger: current.ledger, url: "https://github.com/" + current.repository + ".git" },
  };
  return { userId, workspaceId, repositoryId, current, target };
}

export async function approvalInput(target: ChatReviewTarget, {
  base = "a".repeat(40), expires = new Date(Date.now() + 1_200_000),
} = {}) {
  const { digestObject } = await import("../src/db/workflows.js");
  const { ledgerLayout } = await import("../src/services/ledger-access.js");
  const { owner, branch, hosted, deployment, managementId: management_id } = target;
  const runtime_binding = {
    owner, branch, management_id, base_head_sha: base, ...(hosted
      ? { ledger: ledgerLayout(hosted.ledger), source_digest: createHash("sha256").update(hosted.url).digest("hex") }
      : { deployment }),
  };
  const page = { rows: [], total: 0, truncated: false };
  const validation = {
    status: "validated", operation_count: 1, transaction_count: 1, historical_edit_count: 0,
    assertion_count: 0, account_closure_count: 0, error_count: 0,
  };
  const review = {
    title: "Synthetic review", owner, branch, base_head_sha: base,
    operations: [{ kind: "transaction", type: "insert", summary: "Insert", diff: "private directive" }],
    validation, target_files: ["fixture.beancount"], diff: "private diff",
    impact: { positions: page, assertions: page, padding: page },
  };
  const display = {
    kind: "change_set_preview", summary: review.title, diff: review.diff, ...(hosted
      ? { items: review.operations, target_files: review.target_files, impact: review.impact, base_head_sha: base } : { review }),
  };
  const draft = {
    pending_action_id: "pa_" + randomBytes(8).toString("hex"), action_type: "change_set", schema_version: 1,
    execution_spec: {
      ...(hosted ? { base_head_sha: base } : {}), runtime_binding,
      mutation_plan: {
        preconditions: [{ path: "fixture.beancount", digest: null }], output_digest: "b".repeat(64),
        operations: [{ kind: "append", text: "private directive" }], commit_message: "private commit",
      },
    },
    display, validation, policy: { version: "pending-action-v1", requires_approval: true },
    expires_at: expires.toISOString(), idempotency_key: randomBytes(32).toString("hex"),
    continue_after_approval: false, continuation_reason: "", next_intent_summary: "",
  };
  const digest = digestObject(draft);
  const opaquePayload = {
    ...draft, digest, signature: "sha256:" + digest,
    ...(deployment ? { runtime_seal: "hmac-sha256:" + "f".repeat(64) } : {}),
  };
  const standaloneDigest = deployment
    ? (await import("../src/services/standalone-publication.js")).chatPreview(opaquePayload, deployment, owner, management_id).digest
    : undefined;
  return {
    reviewTarget: target, actionType: draft.action_type, schemaVersion: "1", idempotencyKey: draft.idempotency_key,
    opaquePayload, integrityDigest: digest, baseHeadSha: base, expiresAt: expires, displaySummary: display, standaloneDigest,
  };
}
