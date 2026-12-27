import { config } from "../config.js";
import { modelScope } from "../services/model-policy.js";
import { readBody, retainBody } from "../lib/standalone-chat-memory.js";
import { desc, eq, and, sql } from "drizzle-orm";
import { v4 as uuid } from "uuid";
import { getDb } from "./drizzle.js";
import { conversationMessages, conversations } from "./schema.js";
import { requireOwnerWorkspace } from "./workspaces.js";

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
): Promise<Conversation> {
  const workspace = await requireOwnerWorkspace(userId);
  return createConversationForWorkspace({
    userId,
    workspaceId: workspace.id,
    name,
    tag,
    accountWhitelist: account_whitelist,
  });
}

export async function createConversationForWorkspace(input: {
  userId: string;
  workspaceId: string;
  name: string;
  tag?: string | null;
  accountWhitelist?: string[] | null;
}): Promise<Conversation> {
  const id = uuid().replace(/-/g, "");
  return insertConversationForWorkspace({
    ...input,
    id,
  });
}

export async function ensureConversationForWorkspace(input: {
  id: string;
  userId: string;
  workspaceId: string;
  name: string;
  tag?: string | null;
  accountWhitelist?: string[] | null;
}): Promise<Conversation> {
  await getDb()
    .insert(conversations)
    .values({
      id: input.id,
      userId: input.userId,
      workspaceId: input.workspaceId,
      name: input.name,
      tag: input.tag || null,
      accountWhitelist: input.accountWhitelist?.length ? input.accountWhitelist : null,
    })
    .onConflictDoNothing({ target: conversations.id });
  const conversation = await getConversation(input.id);
  if (!conversation) throw new Error("Conversation could not be ensured");
  return conversation;
}

async function insertConversationForWorkspace(input: {
  id: string;
  userId: string;
  workspaceId: string;
  name: string;
  tag?: string | null;
  accountWhitelist?: string[] | null;
}): Promise<Conversation> {
  const db = getDb();
  const scope = config.standalone ? await modelScope(input.userId) : undefined;
  const rows = await db
    .insert(conversations)
    .values({
      id: input.id,
      userId: input.userId,
      workspaceId: input.workspaceId,
      standaloneBindingId: scope?.bindingId,
      name: scope ? "Untitled conversation" : input.name,
      tag: scope ? null : input.tag || null,
      accountWhitelist: !scope && input.accountWhitelist?.length ? input.accountWhitelist : null,
    })
    .returning();
  return rowToConversation(rows[0]);
}

export async function findConversationByMessageSourceForWorkspace(
  workspaceId: string,
  source: string,
): Promise<Conversation | null> {
  const rows = await getDb()
    .select({ conversation: conversations })
    .from(conversations)
    .innerJoin(conversationMessages, eq(conversationMessages.conversationId, conversations.id))
    .where(and(
      eq(conversations.workspaceId, workspaceId),
      eq(conversationMessages.source, source),
    ))
    .orderBy(desc(conversationMessages.createdAt))
    .limit(1);
  return rows[0] ? rowToConversation(rows[0].conversation) : null;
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
  const db = getDb();
  const row = await db.query.conversations.findFirst({
    where: eq(conversations.id, id),
  });
  if (config.standalone && row) {
    const scope = await modelScope(row.userId);
    if (row.workspaceId !== scope.workspaceId || row.standaloneBindingId !== scope.bindingId) return null;
  }
  return row ? rowToConversation(row) : null;
}

export async function listConversations(userId: string): Promise<Conversation[]> {
  const db = getDb();
  const scope = config.standalone ? await modelScope(userId) : undefined;
  const rows = await db
    .select()
    .from(conversations)
    .where(and(eq(conversations.userId, userId), scope && eq(conversations.workspaceId, scope.workspaceId),
      scope && eq(conversations.standaloneBindingId, scope.bindingId)))
    .orderBy(desc(conversations.createdAt));
  return rows.map(rowToConversation);
}

export async function touchConversation(id: string): Promise<void> {
  const db = getDb();
  await db
    .update(conversations)
    .set({ updatedAt: sql`NOW()` })
    .where(eq(conversations.id, id));
}
