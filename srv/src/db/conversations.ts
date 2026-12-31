import { config } from "../config.js";
import { modelScope } from "../services/model-policy.js";
import { readBody, retainBody } from "../lib/standalone-chat-memory.js";
import { desc, eq, and, isNull, sql } from "drizzle-orm";
import { v4 as uuid } from "uuid";
import { getDb } from "./drizzle.js";
import { agentRuns, conversations } from "./schema.js";
import { currentHostedLedger } from "./hosted-ledger.js";
import { getOwnerWorkspace, requireOwnerWorkspace } from "./workspaces.js";

export interface Conversation {
  id: string;
  user_id: string;
  workspace_id: string | null;
  name: string;
  tag: string | null;
  account_whitelist: string[] | null;
  created_at: string;
  updated_at: string;
}

// The first-generation welcome conversation used the old layout digest
// in its ID. Reuse an existing server-created run after an identity migration.
export async function previousWalkthrough(
  userId: string, workspaceId: string, bindingId: string, requestId: string,
) {
  const [row] = await getDb().select({ id: conversations.id, name: conversations.name })
    .from(conversations).innerJoin(agentRuns, eq(agentRuns.conversationId, conversations.id))
    .where(and(eq(conversations.userId, userId), eq(conversations.workspaceId, workspaceId),
      eq(conversations.hostedBindingId, bindingId), eq(agentRuns.clientRequestId, requestId),
      eq(agentRuns.agentVersion, "srv-onboarding-welcome"))).limit(1);
  return row;
}

function rowToConversation(row: typeof conversations.$inferSelect): Conversation {
  return {
    id: row.id,
    user_id: row.userId,
    workspace_id: row.workspaceId,
    name: config.standalone ? readBody("title:" + row.id)?.content ?? row.name : row.name,
    tag: row.tag,
    account_whitelist: row.accountWhitelist as string[] | null,
    created_at: row.createdAt instanceof Date ? row.createdAt.toISOString() : row.createdAt,
    updated_at: row.updatedAt instanceof Date ? row.updatedAt.toISOString() : row.updatedAt,
  };
}

export async function createConversation(
  userId: string,
  name: string,
  tag?: string | null,
  account_whitelist?: string[] | null,
): Promise<Conversation | null> {
  const workspace = await requireOwnerWorkspace(userId);
  return createConversationForWorkspace({
    userId,
    workspaceId: workspace.id,
    name,
    tag,
    accountWhitelist: account_whitelist,
  });
}

interface NewConversation {
  userId: string;
  workspaceId: string;
  name: string;
  tag?: string | null;
  accountWhitelist?: string[] | null;
}

export async function createConversationForWorkspace(input: NewConversation): Promise<Conversation | null> {
  const id = uuid().replace(/-/g, "");
  return insertConversationForWorkspace({ ...input, id });
}

// Only the hosted onboarding walkthrough uses a deterministic ID. A conflict
// can reuse a row only when both the owner and the original binding match.
export async function ensureConversationForWorkspace(input: NewConversation & {
  id: string;
  expectedBindingId: string;
}): Promise<Conversation | null> {
  if (config.standalone || config.demo) return null;
  return insertConversationForWorkspace(input);
}

async function insertConversationForWorkspace(
  input: NewConversation & { id: string; expectedBindingId?: string },
): Promise<Conversation | null> {
  const scope = config.standalone ? await modelScope(input.userId) : undefined;
  if (scope && input.workspaceId !== scope.workspaceId) return null;
  if (config.demo) {
    const owner = await getOwnerWorkspace(input.userId);
    if (owner?.storage_kind !== "ephemeral" || owner.id !== input.workspaceId) return null;
  }
  return getDb().transaction(async tx => {
    const hosted = !scope && !config.demo ? await currentHostedLedger(input, tx) : null;
    if (!scope && !config.demo && !hosted) return null;
    if (input.expectedBindingId !== undefined && input.expectedBindingId !== hosted?.bindingId) return null;
    const [inserted] = await tx.insert(conversations).values({
      id: input.id,
      userId: input.userId,
      workspaceId: input.workspaceId,
      standaloneBindingId: scope?.bindingId,
      hostedBindingId: hosted?.bindingId,
      name: scope ? "Untitled conversation" : input.name,
      tag: scope ? null : input.tag || null,
      accountWhitelist: !scope && input.accountWhitelist?.length ? input.accountWhitelist : null,
    }).onConflictDoNothing({ target: conversations.id }).returning();
    if (inserted) return rowToConversation(inserted);
    if (!input.expectedBindingId) return null;
    const [existing] = await tx.select().from(conversations).where(and(
      eq(conversations.id, input.id),
      eq(conversations.workspaceId, input.workspaceId),
      eq(conversations.userId, input.userId),
      eq(conversations.hostedBindingId, input.expectedBindingId),
    ));
    return existing ? rowToConversation(existing) : null;
  });
}

export async function updateConversationNameIfCurrent(
  id: string,
  workspaceId: string,
  expectedName: string,
  newName: string,
): Promise<Conversation | null> {
  const db = getDb();
  const rows = await db
    .update(conversations)
    .set({ name: config.standalone ? expectedName : newName, updatedAt: sql`NOW()` })
    .where(and(
      eq(conversations.id, id),
      eq(conversations.workspaceId, workspaceId),
      eq(conversations.name, expectedName),
    ))
    .returning();
  if (config.standalone && rows[0]) retainBody("title:" + id, { blocks: [], content: newName });
  return rows[0] ? rowToConversation(rows[0]) : null;
}

export async function getConversation(id: string): Promise<Conversation | null> {
  const row = await getDb().query.conversations.findFirst({ where: eq(conversations.id, id) });
  if (!row?.workspaceId) return null;
  const scope = await conversationScope(row.userId);
  if (!scope || scope.workspaceId !== row.workspaceId || scope.standaloneBindingId !== row.standaloneBindingId
    || scope.hostedBindingId !== row.hostedBindingId) return null;
  return rowToConversation(row);
}

async function conversationScope(userId: string) {
  if (config.standalone) {
    const scope = await modelScope(userId);
    return { workspaceId: scope.workspaceId, standaloneBindingId: scope.bindingId, hostedBindingId: null };
  }
  if (config.demo) {
    const owner = await getOwnerWorkspace(userId);
    return owner?.storage_kind === "ephemeral"
      ? { workspaceId: owner.id, standaloneBindingId: null, hostedBindingId: null } : null;
  }
  const hosted = await currentHostedLedger({ userId });
  return hosted && { workspaceId: hosted.workspaceId, standaloneBindingId: null, hostedBindingId: hosted.bindingId };
}

type ConversationBinding = { workspaceId: string; hostedBindingId: string | null; standaloneBindingId: string | null };

async function visibleConversations(userId: string, selected?: ConversationBinding) {
  const scope = selected ?? await conversationScope(userId);
  return scope && and(
    eq(conversations.userId, userId),
    eq(conversations.workspaceId, scope.workspaceId),
    scope.standaloneBindingId ? eq(conversations.standaloneBindingId, scope.standaloneBindingId)
      : isNull(conversations.standaloneBindingId),
    scope.hostedBindingId ? eq(conversations.hostedBindingId, scope.hostedBindingId)
      : isNull(conversations.hostedBindingId),
  );
}

export async function listConversations(userId: string, selected?: ConversationBinding): Promise<Conversation[]> {
  const where = await visibleConversations(userId, selected);
  if (!where) return [];
  const rows = await getDb().select().from(conversations).where(where).orderBy(desc(conversations.createdAt));
  return rows.map(rowToConversation);
}

export async function hasVisibleConversation(userId: string): Promise<boolean> {
  const where = await visibleConversations(userId);
  return Boolean(where && (await getDb().select({ id: conversations.id }).from(conversations).where(where).limit(1)).length);
}

export async function touchConversation(id: string): Promise<void> {
  const db = getDb();
  await db
    .update(conversations)
    .set({ updatedAt: sql`NOW()` })
    .where(eq(conversations.id, id));
}
