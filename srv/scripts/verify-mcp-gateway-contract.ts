import assert from "node:assert/strict";
import { guideChangeSchema, projectGuide } from "../src/services/ledger-guide-contract.js";
import {
  approvalRequiredResult,
  McpRuntimeError,
  parsePreparedRuntimeProposal,
  parseRuntimeResponse,
  prepareChangeSetInputSchema,
} from "../src/services/mcp-gateway.js";

const canonicalTransaction = {
  kind: "create_transaction" as const,
  transaction: {
    date: "2026-09-14",
    flag: "*" as const,
    narration: "Lunch",
    postings: [
      { account: "Expenses:Food:Dining", units: { number: "12.50", currency: "CNY" } },
      { account: "Assets:Cash", units: { number: "-12.50", currency: "CNY" } },
    ],
    tags: [],
    links: [],
  },
};

function rejected(value: unknown) {
  const result = prepareChangeSetInputSchema.safeParse(value);
  assert.equal(result.success, false, "input should be rejected locally");
  return result.error.issues;
}

const legacy = rejected({
  operations: [{ op: "add_transaction", date: "2026-09-14", postings: [] }],
});
assert.match(legacy[0]?.message ?? "", /INVALID_ARGUMENTS/);
assert.match(legacy[0]?.message ?? "", /kind=create_transaction/);
assert.match(legacy[0]?.message ?? "", /nested transaction, postings, and units/);
assert.match(legacy[0]?.message ?? "", /Do not retry the unchanged payload/);

const missingKind = rejected({ operations: [{ transaction: canonicalTransaction.transaction }] });
assert.deepEqual(missingKind[0]?.path, ["operations", 0, "kind"]);
assert.match(missingKind[0]?.message ?? "", /canonical operation kind is required/);

const malformedTransaction = rejected({
  operations: [{ kind: "create_transaction", transaction: { postings: [] } }],
});
assert(malformedTransaction.some((issue) => issue.path.join(".") === "operations.0.transaction.date"));
assert(malformedTransaction.some((issue) => issue.path.join(".") === "operations.0.transaction.postings"));

const malformedUnits = rejected({
  operations: [{
    ...canonicalTransaction,
    transaction: {
      ...canonicalTransaction.transaction,
      postings: [
        { account: "Expenses:Food:Dining", units: { number: 12.5, currency: "CNY" } },
        canonicalTransaction.transaction.postings[1],
      ],
    },
  }],
});
assert(malformedUnits.some((issue) => issue.path.join(".") === "operations.0.transaction.postings.0.units.number"));
const unitsIssue = malformedUnits.find((issue) => issue.path.join(".") === "operations.0.transaction.postings.0.units.number");
assert.match(unitsIssue?.message ?? "", /INVALID_ARGUMENTS/);
assert.match(unitsIssue?.message ?? "", /Do not retry the unchanged payload/);

const unsupported = rejected({ operations: [{ kind: "rename_account" }] });
assert.deepEqual(unsupported[0]?.path, ["operations", 0, "kind"]);
assert.match(unsupported[0]?.message ?? "", /UNSUPPORTED_CHANGE/);

assert.equal(prepareChangeSetInputSchema.safeParse({ operations: [canonicalTransaction] }).success, true);

function operationWithCost(kind: "create_transaction" | "update_transaction", cost: unknown) {
  return {
    kind,
    ...(kind === "update_transaction" ? {
      transaction_ref: "txn_v1_synthetic",
      revision_fingerprint: `sha256:${"1".repeat(64)}`,
    } : {}),
    transaction: {
      ...canonicalTransaction.transaction,
      postings: [
        { account: "Assets:Test:Shares", units: { number: "1.20820", currency: "TESTSHARE" }, cost },
        canonicalTransaction.transaction.postings[1],
      ],
    },
  };
}

for (const kind of ["create_transaction", "update_transaction"] as const) {
  for (const cost of [
    { number: "188.7936500", currency: "EUR" },
    { number: "0.00000", currency: "EUR" },
    { number: "+188.79365", currency: "EUR", date: "2026-10-06" },
  ]) {
    const parsed = prepareChangeSetInputSchema.parse({ operations: [operationWithCost(kind, cost)] });
    const operation = parsed.operations[0];
    assert(operation && (operation.kind === "create_transaction" || operation.kind === "update_transaction"));
    assert.deepEqual(operation.transaction.postings[0]?.cost, cost);
    assert.equal(operation.transaction.postings[0]?.units.number, "1.20820");
  }
  const invalidCosts: Array<[unknown, string]> = [
    [null, "cost"],
    [{}, "cost.number"],
    [{ number: 188.79365, currency: "EUR" }, "cost.number"],
    [{ number: "-1", currency: "EUR" }, "cost.number"],
    [{ number: "NaN", currency: "EUR" }, "cost.number"],
    [{ number: "1e2", currency: "EUR" }, "cost.number"],
    [{ number: "١", currency: "EUR" }, "cost.number"],
    [{ number: "1\n2020-01-01 open Assets:Injected", currency: "EUR" }, "cost.number"],
    [{ number: "1" }, "cost.currency"],
    [{ number: "1", currency: "EUR}" }, "cost.currency"],
    [{ number: "1", currency: "EUR", date: "2026-02-30" }, "cost.date"],
    [{ number: "1", currency: "EUR", date: null }, "cost.date"],
    [{ number: "1", currency: "EUR", date: "2026-1-01" }, "cost.date"],
    [{ number: "1", currency: "EUR", total: "100" }, "cost"],
    [{ number: "1", currency: "EUR", label: "lot" }, "cost"],
  ];
  for (const [cost, suffix] of invalidCosts) {
    const issues = rejected({ operations: [operationWithCost(kind, cost)] });
    assert(issues.some((issue) => issue.path.join(".") === `operations.0.transaction.postings.0.${suffix}`));
    assert(issues.every((issue) => !issue.message.includes("Injected")));
  }
}

const detailWithCost = {
  status: "ok",
  result: { transaction: { postings: [{
    account: "Assets:Test:Shares",
    cost: "legacy cost representation",
    cost_basis: { number: "188.7936500", currency: "EUR", date: "2026-10-06", label: "lot-A" },
  }] } },
};
assert.deepEqual(
  await parseRuntimeResponse(new Response(JSON.stringify(detailWithCost))), detailWithCost,
);

const structuredError = new Response(JSON.stringify({
  status: "error",
  error: {
    code: "INVALID_ARGUMENTS",
    message: "units.number must be a decimal string",
    retryable: false,
    details: {
      path: "operations[0].transaction.postings[1].units.number",
      remediation: "Provide units.number as a decimal string.",
      provider_output: "secret-provider-payload",
    },
  },
}), { status: 400, headers: { "content-type": "application/json" } });
await assert.rejects(
  parseRuntimeResponse(structuredError),
  (error: unknown) => {
    assert(error instanceof McpRuntimeError);
    assert.equal(error.payload.error.code, "INVALID_ARGUMENTS");
    assert.equal(error.payload.error.details?.path, "operations[0].transaction.postings[1].units.number");
    assert.equal(error.payload.error.remediation, "Provide units.number as a decimal string.");
    assert.equal(error.payload.error.details?.provider_output, undefined);
    assert.doesNotMatch(error.message, /secret-provider-payload/);
    return true;
  },
);

await assert.rejects(
  parseRuntimeResponse(new Response("provider-secret-output", { status: 502 })),
  (error: unknown) => {
    assert(error instanceof McpRuntimeError);
    assert.equal(error.payload.error.code, "RUNTIME_INVALID_RESPONSE");
    assert.doesNotMatch(error.message, /provider-secret-output/);
    return true;
  },
);

await assert.rejects(
  parseRuntimeResponse(new Response(JSON.stringify({
    status: "error",
    error: {
      code: "INVALID_ARGUMENTS",
      message: "Authorization bearer leaked-value",
      details: {
        path: "/private/repository/data/main.beancount",
        remediation: "Use token secret-value and Assets:Private:Account",
      },
    },
  }), { status: 400 })),
  (error: unknown) => {
    assert(error instanceof McpRuntimeError);
    assert.equal(error.payload.error.message, "Ledger runtime returned a sanitized error");
    assert.equal(error.payload.error.details, undefined);
    assert.doesNotMatch(error.message, /leaked-value|secret-value|Assets:Private/);
    return true;
  },
);

const validRuntime = await parseRuntimeResponse(new Response(JSON.stringify({
  status: "approval_required",
  action: {
    status: "PENDING_ACTION",
    pending_action_id: `pa_${"1".repeat(16)}`,
    action_type: "change_set",
    schema_version: 2,
    execution_spec: {
      mutation_plan: {
        version: 3,
        operations: [{ operation: "append", target_file: "data/agent_inc/main.beancount" }],
        commit_message: "Record lunch",
        remediation: "Correct the change set.",
        preconditions: [{ path: "data/agent_inc/main.beancount", digest: null }],
        semantic_facts: [],
      },
      runtime_binding: {
        owner: "user_1",
        branch: "main",
        ledger: { entry_path: "data/main.beancount", sidecar_main_path: null, sidecar_write_dir: "data/agent_inc" },
        base_head_sha: "a".repeat(40),
      },
    },
    display: { kind: "change_set_preview" },
    validation: { status: "validated" },
    policy: { version: "pending-action-v1", requires_approval: true },
    expires_at: "2026-09-14T12:00:00+00:00",
    idempotency_key: "b".repeat(64),
    continue_after_approval: false,
    continuation_reason: "",
    next_intent_summary: "",
    digest: "c".repeat(64),
    signature: `sha256:${"c".repeat(64)}`,
    message: "Prepared action is awaiting explicit user approval.",
  },
  review: {
    title: "Review ledger change set",
    owner: "user_1",
    branch: "main",
    base_head_sha: "a".repeat(40),
    operations: [{ kind: "transaction_preview" }],
    validation: { status: "validated" },
    target_files: ["data/agent_inc/main.beancount"],
  },
  base_head_sha: "a".repeat(40),
}), { status: 200, headers: { "content-type": "application/json" } }));
assert.equal(validRuntime.status, "approval_required");
assert.equal(validRuntime.base_head_sha, "a".repeat(40));
assert.equal(parsePreparedRuntimeProposal(validRuntime).baseHeadSha, "a".repeat(40));

assert.throws(
  () => parsePreparedRuntimeProposal({ status: "approval_required", action: {}, review: {}, base_head_sha: "x" }),
  (error: unknown) => error instanceof McpRuntimeError && error.payload.error.code === "RUNTIME_INVALID_RESPONSE",
);

const approval = approvalRequiredResult({ id: "proposal_1" }, "https://app.example/approve/proposal_1");
const approvalPayload = JSON.parse(approval.content[0]?.text ?? "null") as Record<string, unknown>;
assert.equal(approvalPayload.status, "approval_required");
assert.equal(approvalPayload.approval_url, "https://app.example/approve/proposal_1");

const status = { version: 1, state: "available", digest: "1".repeat(64) };
const marked = { ...status, text: "private-fixture", extra: "untrusted" };
assert.deepEqual(projectGuide(marked), status);
assert.deepEqual(projectGuide(marked, true), { ...status, text: marked.text });
assert.equal(projectGuide(undefined, true), undefined);
assert.deepEqual(projectGuide({ ...marked, state: "absent" }, true), { version: 1, state: "absent" });
for (const text of [undefined, "x".repeat(8193), "油".repeat(3000), "x\0y"]) {
  assert.throws(() => projectGuide({ ...marked, text }, true));
}
const expected_head_sha = "b".repeat(40);
const edit = { action: "replace", before: "a", after: "b", expected_head_sha };
assert(guideChangeSchema.safeParse(edit).success);
for (const invalid of [{ ...edit, before: undefined }, { ...edit, action: "clear" }, { ...edit, path: "other" },
  { ...edit, expected_head_sha: "HEAD" }, { ...edit, after: "x\ny" }, { ...edit, after: "x".repeat(501) }]) {
  assert(!guideChangeSchema.safeParse(invalid).success);
}
assert(prepareChangeSetInputSchema.safeParse({ operations: [canonicalTransaction], expected_head_sha }).success);
assert(!prepareChangeSetInputSchema.safeParse({ operations: [canonicalTransaction], expected_head_sha: "HEAD" }).success);
console.log("MCP gateway contract verification passed");
