import { readFileSync } from "node:fs";
import assert from "node:assert/strict";

const db = readFileSync(new URL("../src/db/mcp-proposals.ts", import.meta.url), "utf8");
const service = readFileSync(new URL("../src/services/mcp-proposals.ts", import.meta.url), "utf8");
const routes = readFileSync(new URL("../src/routes/mcp-proposals.ts", import.meta.url), "utf8");
const connections = readFileSync(new URL("../src/services/mcp-connections.ts", import.meta.url), "utf8");
const migration = readFileSync(new URL("../drizzle/0012_mcp_proposal_lifecycle.sql", import.meta.url), "utf8");

assert.match(migration, /encrypted_payload text/);
assert.match(migration, /mcp_operations/);
assert.match(migration, /state IN \('queued','dispatching','succeeded','failed','reconciliation_required','cancelled'\)/);
assert.match(db, /SELECT \* FROM mcp_proposals WHERE id = \$1 AND owner_user_id = \$2/);
assert.match(db, /state = 'queued'/);
assert.match(db, /dispatch_started_at IS NULL/);
assert.match(db, /dispatch_started_at IS NOT NULL/);
assert.match(service, /aes-256-gcm/);
assert.match(service, /MCP_PROPOSAL_ENCRYPTION_KEY/);
assert.match(service, /MCP_PROPOSAL_SHARED_SECRET/);
assert.match(service, /canonical_action/);
assert.match(service, /exact_review/);
assert.match(service, /reconciliation_required/);
assert.match(service, /resolveMcpConnectionForUser/);
assert.doesNotMatch(service, /validated_head_sha[^\n]*base_head_sha/);
assert.match(service, /invalidateProposal\(/);
assert.match(service, /\/ledger\/v1\/execute/);
assert.match(service, /X-Agent-Core-Secret/);
assert.match(service, /runtimeLedger\(resolved\.ledger\)/);
assert.match(connections, /publication: input\.accessMode === "write" \? \{ purpose: "ledger"/);
assert.match(connections, /ledger\.management_id !== input\.approvedVersion/);
assert.match(routes, /BROWSER_SESSION_REQUIRED/);
assert.match(routes, /CSRF_ORIGIN_INVALID/);
assert.match(routes, /Cache-Control.*no-store/);
assert.doesNotMatch(routes, /opaque_payload/);

console.log("[mcp-proposal-lifecycle] Static lifecycle contract verification passed.");
