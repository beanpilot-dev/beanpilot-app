import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { getDb } from "../src/db/drizzle.js";
import { githubIdentities, workspaceMembers, githubInstallations, githubRepositories, workspaceLedgerConfigs, workspaces } from "../src/db/schema.js";

export async function seedHostedLedger(workspaceId: string) {
  const installationId = randomUUID();
  const repositoryId = randomUUID();
  const db = getDb();
  const [actor] = await db.select({ id: workspaceMembers.userId }).from(workspaceMembers)
    .where(eq(workspaceMembers.workspaceId, workspaceId));
  await db.insert(githubIdentities).values({ id: randomUUID(), userId: actor.id, githubUserId: 112, login: "fixture" });
  await db.insert(githubInstallations).values({
    authorizedGithubUserId: 112, userPermission: "write", permissions: { contents: "write" },
    id: installationId, workspaceId, installationId: 110, githubAccountId: 112, status: "active",
    lastCheckStatus: "healthy", lastCheckedAt: new Date(),
  });
  await db.insert(githubRepositories).values({
    id: repositoryId, workspaceId, installationId, repoId: 111, defaultBranch: "books",
    fullName: "fixture/one", owner: "fixture", enabledStatus: "enabled",
  });
  await db.insert(workspaceLedgerConfigs).values({
    workspaceId, repositoryId, setupStatus: "completed", validationStatus: "valid",
    beancountEntryPath: "main.bean", sidecarMainPath: "sidecar/main.bean", sidecarWriteDir: "sidecar",
    validatedHeadSha: "a".repeat(40), validatedAt: new Date(),
  });
  await db.update(workspaces).set({ integrationStatus: "ready" }).where(eq(workspaces.id, workspaceId));
  return { repositoryId, installationId };
}
