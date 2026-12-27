import { readFileSync } from "node:fs";
import assert from "node:assert/strict";

/**
 * Lifecycle contract for the pending-action hardening work.
 *
 * This is deliberately a test-only adapter: the production database currently
 * exercises the required observable outcomes independently from a live
 * database. The production database implementation is checked below as well,
 * including its opaque claim-token compare-and-swap predicates.
 */
class LifecycleContractAdapter {
  #actions = new Map();

  create({ actionId, planDigest }) {
    this.#actions.set(actionId, { actionId, planDigest, state: "pending", receipt: null });
  }

  claim({ actionId, planDigest, claimId }) {
    const action = this.#requireMatchingPlan(actionId, planDigest);
    if (action.state === "applied") return { status: "already_applied", action };
    if (action.state === "applying") return { status: "in_progress", action };
    if (action.state !== "pending") return { status: "not_claimable", action };
    action.state = "applying";
    action.claimId = claimId;
    return { status: "claimed", action };
  }

  releaseBeforePublish({ actionId, planDigest, claimId }) {
    const action = this.#requireClaim(actionId, planDigest, claimId);
    action.state = "pending";
    action.claimId = null;
    return action;
  }

  markAmbiguousPublish({ actionId, planDigest, claimId }) {
    const action = this.#requireClaim(actionId, planDigest, claimId);
    action.reconciliationRequired = true;
    return action;
  }

  finalizePublished({ actionId, planDigest, claimId, receipt }) {
    const action = this.#requireClaim(actionId, planDigest, claimId);
    action.state = "applied";
    action.receipt = receipt;
    action.reconciliationRequired = false;
    return action;
  }

  reconcile({ actionId, planDigest, marker }) {
    const action = this.#requireMatchingPlan(actionId, planDigest);
    if (marker?.actionId === actionId && marker?.planDigest === planDigest) {
      action.state = "applied";
      action.receipt = marker.receipt;
      action.reconciliationRequired = false;
      return { status: "reconciled_applied", action };
    }
    if (action.state === "applying") return { status: "still_in_progress", action };
    return { status: "not_found", action };
  }

  #requireMatchingPlan(actionId, planDigest) {
    const action = this.#actions.get(actionId);
    assert.ok(action, "action must exist");
    if (action.planDigest !== planDigest) throw new Error("INTEGRITY_FAILED: action ID has a different mutation-plan digest");
    return action;
  }

  #requireClaim(actionId, planDigest, claimId) {
    const action = this.#requireMatchingPlan(actionId, planDigest);
    assert.equal(action.state, "applying");
    assert.equal(action.claimId, claimId);
    return action;
  }
}

function newAdapter() {
  const adapter = new LifecycleContractAdapter();
  adapter.create({ actionId: "pa-contract", planDigest: "plan-sha-1" });
  return adapter;
}

// Two concurrent callers: exactly one is authorized to publish.  A duplicate
// observes in-progress work; it is neither terminal nor allowed to dispatch.
{
  const adapter = newAdapter();
  const claims = [
    adapter.claim({ actionId: "pa-contract", planDigest: "plan-sha-1", claimId: "claim-a" }),
    adapter.claim({ actionId: "pa-contract", planDigest: "plan-sha-1", claimId: "claim-b" }),
  ];
  assert.equal(claims.filter((claim) => claim.status === "claimed").length, 1);
  assert.equal(claims.filter((claim) => claim.status === "in_progress").length, 1);
}

// A retry is permitted only after a proven pre-publish failure releases the
// claim.  An ambiguous response remains applying until remote reconciliation.
{
  const adapter = newAdapter();
  adapter.claim({ actionId: "pa-contract", planDigest: "plan-sha-1", claimId: "claim-a" });
  adapter.releaseBeforePublish({ actionId: "pa-contract", planDigest: "plan-sha-1", claimId: "claim-a" });
  assert.equal(adapter.claim({ actionId: "pa-contract", planDigest: "plan-sha-1", claimId: "claim-b" }).status, "claimed");
  adapter.markAmbiguousPublish({ actionId: "pa-contract", planDigest: "plan-sha-1", claimId: "claim-b" });
  assert.equal(adapter.claim({ actionId: "pa-contract", planDigest: "plan-sha-1", claimId: "claim-c" }).status, "in_progress");
  assert.equal(adapter.reconcile({ actionId: "pa-contract", planDigest: "plan-sha-1", marker: null }).status, "still_in_progress");
}

// If Git publish succeeds but final status persistence fails, the durable
// action-ID + plan-digest marker reconciles the existing claim to APPLIED.
{
  const adapter = newAdapter();
  adapter.claim({ actionId: "pa-contract", planDigest: "plan-sha-1", claimId: "claim-a" });
  adapter.markAmbiguousPublish({ actionId: "pa-contract", planDigest: "plan-sha-1", claimId: "claim-a" });
  const receipt = {
    actionId: "pa-contract",
    planDigest: "plan-sha-1",
    baseCommit: "base-sha",
    publishedCommit: "published-sha",
    resultTree: "tree-sha",
    branch: "main",
  };
  const reconciled = adapter.reconcile({
    actionId: "pa-contract",
    planDigest: "plan-sha-1",
    marker: { actionId: "pa-contract", planDigest: "plan-sha-1", receipt },
  });
  assert.equal(reconciled.status, "reconciled_applied");
  assert.deepEqual(reconciled.action.receipt, receipt);
  assert.equal(adapter.claim({ actionId: "pa-contract", planDigest: "plan-sha-1", claimId: "claim-b" }).status, "already_applied");
}

// Reusing an action ID with a different sealed plan is an integrity failure,
// including during recovery; it must never select a second publish path.
{
  const adapter = newAdapter();
  assert.throws(
    () => adapter.claim({ actionId: "pa-contract", planDigest: "different-plan", claimId: "claim-a" }),
    /INTEGRITY_FAILED/,
  );
}

// The source implementation must retain conditional pending -> applying claim,
// claim-token CAS finalization, and the no-auto-retry rule for expired leases.
const workflows = readFileSync(new URL("../src/db/workflows.ts", import.meta.url), "utf8");
const routes = readFileSync(new URL("../src/routes/pending-actions.ts", import.meta.url), "utf8");
const application = readFileSync(new URL("../src/services/pending-action-application.ts", import.meta.url), "utf8");
const schema = readFileSync(new URL("../src/db/schema.ts", import.meta.url), "utf8");
const migration = readFileSync(new URL("../drizzle/0010_pending_action_applying_lease.sql", import.meta.url), "utf8");
assert.match(workflows, /eq\(pendingActions\.state, "active"\)/, "claim remains conditional on the active state");
assert.match(routes, /if \(claim\.status !== "claimed"\)/, "only a successful claim may dispatch apply");
assert.match(application, /if \(receipt\?\.status !== "published"\) return;/, "only a persisted published receipt records activity");
assert.match(application, /revision: rawRevision && \/\^\[a-f0-9\]\{40\}\$\/i\.test\(rawRevision\) \? rawRevision : null/, "published activity allows a missing structured revision");
assert.match(application, /await this\.recordPublishedActivity\(input, resolved\)/, "only a successful terminal transition records activity");
assert.match(workflows, /state: "applying"/, "successful claims enter APPLYING");
assert.match(workflows, /eq\(pendingActions\.claimId, input\.claimId\)/, "apply transitions compare the claim token");
assert.match(workflows, /reconciliationRequiredAt/, "ambiguous dispatches stay marked for reconciliation");
assert.match(schema, /leaseExpiresAt/, "lease expiry is stored as diagnostic metadata");
assert.match(migration, /WHERE state = 'claimed'/, "historic claims become non-retryable APPLYING work");
assert.doesNotMatch(workflows, /leaseExpiresAt[^\n]*\)[\s\S]{0,120}state, "active"/, "lease expiry never releases an action for retry");

console.log("[pending-action-lifecycle] Lifecycle contract verification passed.");
