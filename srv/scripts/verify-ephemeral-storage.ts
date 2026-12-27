import assert from "node:assert/strict";
import type { Workspace } from "../src/db/workspaces.js";
import { demoBinding } from "../src/services/demo-binding.js";
import { resolveWorkspaceStorage } from "../src/services/workspace-storage.js";

const workspace: Workspace = {
  id: "1".repeat(32), name: "Fixture", storage_kind: "ephemeral",
  integration_status: "ready", integration_status_reason: null,
  created_at: new Date(), updated_at: new Date(),
};
const owner = { userId: "owner", workspaceId: workspace.id, key: "session", isActive: () => true };
const other = { userId: "other", workspaceId: "2".repeat(32), key: "other-session", isActive: () => true };

assert.equal(await resolveWorkspaceStorage(workspace, owner), null);
const github = { ...workspace, storage_kind: "github" } as const;
assert.equal(await resolveWorkspaceStorage(github, owner), null);
await demoBinding.run(owner, async () => {
  assert.equal(await resolveWorkspaceStorage(github, owner), null);
  assert.equal(await resolveWorkspaceStorage(workspace, other), null);
  assert.equal(await resolveWorkspaceStorage({ ...workspace, id: other.workspaceId }, owner), null);
  assert.equal(await resolveWorkspaceStorage({ ...workspace, integration_status: "revoked" }, owner), null);
});
const invalid = { ...owner, workspaceId: "invalid" };
await demoBinding.run(invalid, async () => {
  assert.equal(await resolveWorkspaceStorage({ ...workspace, id: invalid.workspaceId }, invalid), null);
});

// Expiry or sign-out can occur after the request has entered its context.
let active = true;
await demoBinding.run({ ...owner, isActive: () => active }, async () => {
  const storage = await resolveWorkspaceStorage(workspace, owner);
  assert.ok(storage);
  active = false;
  assert.equal(await storage.acquireRepository(), null);
  assert.equal(await resolveWorkspaceStorage(workspace, owner), null);
});

const bindings = await Promise.all([owner, other].map((guest) => demoBinding.run(guest, async () => {
  const storage = await resolveWorkspaceStorage({ ...workspace, id: guest.workspaceId }, guest);
  assert.ok(storage?.kind === "ephemeral");
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(await storage.acquireRepository(), { url: `demo:${guest.workspaceId}`, token: "" });
  return storage;
})));
assert.equal(await bindings[0].acquireRepository(), null);
assert.equal(await demoBinding.run(other, bindings[0].acquireRepository), null);
assert.equal(await demoBinding.run({ ...owner, key: "new-session" }, bindings[0].acquireRepository), null);
console.log("Ephemeral storage isolation checks passed");
