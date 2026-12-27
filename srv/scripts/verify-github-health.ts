import assert from "node:assert/strict";
import { classifyGitHubHealthFailure } from "../src/services/github.js";
import { isGitHubHealthCheckFresh, shouldRecheckGitHubHealth } from "../src/services/github-health.js";
import { assertValidTransition } from "../src/services/github-state.js";

assert.deepEqual(classifyGitHubHealthFailure(404), {
  status: "app_removed",
  reasonCode: "installation_not_found",
});
assert.deepEqual(classifyGitHubHealthFailure(403), {
  status: "unavailable",
  reasonCode: "github_authorization_unavailable",
});
assert.deepEqual(classifyGitHubHealthFailure(null), {
  status: "unavailable",
  reasonCode: "github_api_unavailable",
});

const now = Date.now();
assert.equal(isGitHubHealthCheckFresh("healthy", new Date(now - 60_000), now), true);
assert.equal(isGitHubHealthCheckFresh("healthy", new Date(now - 5 * 60_000), now), false);
assert.equal(isGitHubHealthCheckFresh("unavailable", new Date(now), now), false);
assert.equal(isGitHubHealthCheckFresh("healthy", null, now), false);
assert.equal(shouldRecheckGitHubHealth("healthy", new Date(now - 60_000), now), false);
assert.equal(shouldRecheckGitHubHealth("healthy", new Date(now - 6 * 60_000), now), true);
assert.equal(shouldRecheckGitHubHealth("unavailable", new Date(now - 10_000), now), false);
assert.equal(shouldRecheckGitHubHealth("unavailable", new Date(now - 31_000), now), true);
assert.equal(shouldRecheckGitHubHealth("unchecked", null, now), true);

assert.doesNotThrow(() => assertValidTransition("ready", "revoked"));
assert.doesNotThrow(() => assertValidTransition("ready", "suspended"));
assert.doesNotThrow(() => assertValidTransition("revoked", "ready"));
assert.doesNotThrow(() => assertValidTransition("suspended", "ready"));

console.log("GitHub health classification, freshness, and recovery transitions verified.");
