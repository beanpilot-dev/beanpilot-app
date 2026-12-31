import { modelBindingId } from "../services/model-catalog.js";
import { randomUUID } from "node:crypto";
import { hashPassword, verifyPassword } from "better-auth/crypto";
import { and, eq, exists, gt, isNotNull, sql } from "drizzle-orm";
import { z } from "zod";
import { config, requireStandaloneConfig } from "../config.js";
import { identifyStandaloneBinding, sameBinding } from "../services/standalone-runtime.js";
import { getDb } from "./drizzle.js";
import { accounts, mcpConnections, sessions, standaloneBindings, users, workspaceMembers, workspaces } from "./schema.js";
import { invalidateStandaloneProposals } from "./standalone-proposals.js";

type Database = Pick<ReturnType<typeof getDb>, "select" | "execute">;

interface OwnerLookup {
  db?: Database;
  session?: { id: string; userId: string };
}

export async function getStandaloneOwner({ db = getDb(), session }: OwnerLookup = {}) {
  // Rebind updates the tuple and deletes sessions atomically. Verify both in
  // the same snapshot so a previously authenticated cookie cannot cross it.
  const currentSession = session && exists(
    db.select({ id: sessions.id }).from(sessions).where(and(
      eq(sessions.id, session.id), eq(sessions.userId, session.userId),
      eq(sessions.userId, standaloneBindings.ownerUserId), gt(sessions.expiresAt, sql`NOW()`),
    )),
  );
  const [owner] = await db.select({
    userId: standaloneBindings.ownerUserId,
    workspace: workspaces,
    binding: {
      source_id: standaloneBindings.sourceId,
      branch: standaloneBindings.branch,
      config_version: standaloneBindings.configVersion,
    },
  })
    .from(standaloneBindings)
    .innerJoin(workspaces, eq(workspaces.id, standaloneBindings.workspaceId))
    .innerJoin(workspaceMembers, and(
      eq(workspaceMembers.workspaceId, workspaces.id),
      eq(workspaceMembers.userId, standaloneBindings.ownerUserId),
    ))
    .where(and(eq(workspaces.storageKind, "standalone"), eq(workspaceMembers.role, "owner"), currentSession))
    .limit(1);
  return owner ?? null;
}

// Check the deployment before any seeding, guest cleanup or public sign-in.
// An empty migrated database can serve the local initialization screen.
export async function verifyDeploymentDatabase(db: Database = getDb()): Promise<void> {
  const result = await db.execute<{
    guest: boolean; has_binding: boolean; has_standalone: boolean; has_other_storage: boolean; has_users: boolean;
  }>(sql`SELECT
    current_database() = 'beanpilot_demo' AS guest,
    EXISTS (SELECT 1 FROM standalone_bindings) AS has_binding,
    EXISTS (SELECT 1 FROM workspaces WHERE storage_kind = 'standalone') AS has_standalone,
    EXISTS (SELECT 1 FROM workspaces WHERE storage_kind <> 'standalone') AS has_other_storage,
    EXISTS (SELECT 1 FROM "user") AS has_users`);
  const row = result.rows[0];
  if (row.guest !== config.demo || (config.standalone
    ? row.has_other_storage || (row.has_users && !row.has_binding) || row.has_binding !== row.has_standalone
    : row.has_binding || row.has_standalone)) {
    throw new Error("Database does not match the deployment mode");
  }
}

const credentials = z.strictObject({
  email: z.string().trim().toLowerCase().max(254).email(),
  password: z.string().min(8).max(128),
});

async function matchesOwner(db: Database, userId: string, { email, password }: z.infer<typeof credentials>) {
  const [account] = await db.select({ hash: accounts.password }).from(accounts)
    .innerJoin(users, eq(users.id, accounts.userId))
    .where(and(eq(users.id, userId), eq(users.email, email), eq(accounts.providerId, "credential"),
      eq(accounts.accountId, userId)));
  return Boolean(account?.hash && await verifyPassword({ hash: account.hash, password }));
}

export async function authenticateStandaloneOwner(input: unknown) {
  requireStandaloneConfig();
  const parsed = credentials.safeParse(input);
  if (!parsed.success) return null;
  await verifyDeploymentDatabase();
  const owner = await getStandaloneOwner();
  return owner && await matchesOwner(getDb(), owner.userId, parsed.data) ? owner : null;
}

export async function configureStandaloneOwner(command: "init" | "rebind", input: unknown) {
  requireStandaloneConfig();
  const parsed = credentials.safeParse(input);
  if (!parsed.success) return { ok: false, code: "invalid_credentials" };
  const { email, password } = parsed.data;
  return getDb().transaction(async (tx) => {
    // Serialize local commands across processes. Uniqueness and both foreign
    // keys still protect the invariant if a different client writes directly.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('beanpilot:standalone-owner'))`);
    await verifyDeploymentDatabase(tx);
    const owner = await getStandaloneOwner({ db: tx });
    if (owner) {
      if (command !== "rebind") return { ok: false, code: "owner_already_initialized" };
      if (!await matchesOwner(tx, owner.userId, parsed.data)) {
        return { ok: false, code: "invalid_credentials" };
      }
    } else if (command !== "init") {
      return { ok: false, code: "owner_not_initialized" };
    }

    const userId = owner?.userId ?? randomUUID();
    const { status, binding } = await identifyStandaloneBinding(userId);
    if (!binding) return { ok: false, code: status };
    const values = { sourceId: binding.source_id, branch: binding.branch, configVersion: binding.config_version };
    if (owner) {
      if (status !== "ready") return { ok: false, code: status };
      if (!sameBinding(owner.binding, binding)) {
        // Lock the referenced row before retiring its connections. A concurrent
        // create must either finish before this delete or see the new binding.
        await tx.select({ id: standaloneBindings.workspaceId }).from(standaloneBindings)
          .where(eq(standaloneBindings.workspaceId, owner.workspace.id)).for("update");
        if (await publicationPending(owner.workspace.id, tx)) {
          return { ok: false, code: "publication_unconfirmed" };
        }
        await tx.execute(sql`DELETE FROM personal_model_credentials WHERE workspace_id=${owner.workspace.id}`);
        await tx.execute(sql`DELETE FROM model_selections WHERE workspace_id=${owner.workspace.id}`);
        // A later A→B→A rebind must not resurrect old conversations.
        await tx.execute(sql`UPDATE conversations SET standalone_binding_id=NULL WHERE workspace_id=${owner.workspace.id}`);
        await tx.execute(sql`DELETE FROM agent_run_tool_details d USING agent_runs r, conversations c
          WHERE d.run_id=r.id AND r.conversation_id=c.id AND c.workspace_id=${owner.workspace.id}`);
        await tx.execute(sql`DELETE FROM agent_run_activities a USING agent_runs r, conversations c
          WHERE a.category='tool' AND a.run_id=r.id AND r.conversation_id=c.id AND c.workspace_id=${owner.workspace.id}`);
        const retired = await tx.delete(mcpConnections).where(and(
          eq(mcpConnections.workspaceId, owner.workspace.id), isNotNull(mcpConnections.standaloneSourceId),
        )).returning({ id: mcpConnections.id });
        if (retired.length) await invalidateStandaloneProposals(tx, retired.map(row => row.id));
        await tx.update(standaloneBindings).set(values).where(eq(standaloneBindings.ownerUserId, owner.userId));
        await tx.delete(sessions).where(eq(sessions.userId, owner.userId));
      }
    } else {
      // Only a positively identified source can be pinned. A known ledger
      // problem can then be repaired manually via the owner's status screen.
      const workspaceId = randomUUID();
      await tx.insert(users).values({ id: userId, email, name: "Owner", emailVerified: true });
      await tx.insert(accounts).values({
        id: randomUUID(), accountId: userId, providerId: "credential", userId,
        password: await hashPassword(password),
      });
      await tx.insert(workspaces).values({ id: workspaceId, name: "My ledger", storageKind: "standalone" });
      await tx.insert(workspaceMembers).values({ id: randomUUID(), workspaceId, userId, role: "owner" });
      await tx.insert(standaloneBindings).values({ ...values, workspaceId, ownerUserId: userId });
    }
    return { ok: true, code: status };
  });
}

// Serialize the last authorization check with owner rebind. Keep the mark
// until Git has a definite outcome, including across process restarts.
export async function beginChatPublication(input: {
  workspaceId: string; userId: string; actionId: string; claimId: string;
  binding: NonNullable<Awaited<ReturnType<typeof getStandaloneOwner>>>["binding"];
}) {
  const { workspaceId, userId, binding } = input;
  return getDb().transaction(async tx => {
    const locked = await tx.execute(sql`SELECT 1 FROM standalone_bindings WHERE workspace_id=${workspaceId}
      AND owner_user_id=${userId} AND source_id=${binding.source_id} AND branch=${binding.branch}
      AND config_version=${binding.config_version} FOR UPDATE`);
    if (!locked.rowCount || await publicationPending(workspaceId, tx)) return false;
    const mark = await tx.execute(sql`UPDATE pending_actions SET standalone_dispatched_at=NOW()
      WHERE id=${input.actionId} AND workspace_id=${workspaceId}
      AND claimed_by_user_id=${userId} AND claim_id=${input.claimId} AND state='applying'
      AND standalone_dispatched_at IS NULL AND expires_at>NOW()
      AND EXISTS (SELECT 1 FROM conversations c WHERE c.id=pending_actions.conversation_id
        AND c.workspace_id=${workspaceId} AND c.user_id=${userId}
        AND c.standalone_binding_id=${modelBindingId(binding)})`);
    return Boolean(mark.rowCount);
  });
}

export async function publicationPending(workspaceId: string, db: Pick<Database, "execute"> = getDb()) {
  const match = await db.execute(sql`SELECT 1 FROM pending_actions
    WHERE workspace_id=${workspaceId} AND state='applying' AND standalone_dispatched_at IS NOT NULL`);
  return Boolean(match.rowCount);
}
