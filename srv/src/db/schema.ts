import {
  bigint,
  boolean,
  check,
  foreignKey,
  index,
  integer,
  json,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

const now = sql`NOW()`;

export const users = pgTable("user", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  emailVerified: boolean("emailVerified").notNull().default(false),
  image: text("image"),
  locale: text("locale"),
  createdAt: timestamp("createdAt", { withTimezone: true }).notNull().default(now),
  updatedAt: timestamp("updatedAt", { withTimezone: true }).notNull().default(now),
});

export const sessions = pgTable(
  "session",
  {
    id: text("id").primaryKey(),
    expiresAt: timestamp("expiresAt", { withTimezone: true }).notNull(),
    token: text("token").notNull().unique(),
    createdAt: timestamp("createdAt", { withTimezone: true }).notNull().default(now),
    updatedAt: timestamp("updatedAt", { withTimezone: true }).notNull().default(now),
    ipAddress: text("ipAddress"),
    userAgent: text("userAgent"),
    userId: text("userId")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
  },
  (table) => [index("idx_session_userId").on(table.userId)],
);

export const accounts = pgTable(
  "account",
  {
    id: text("id").primaryKey(),
    accountId: text("accountId").notNull(),
    providerId: text("providerId").notNull(),
    userId: text("userId")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    accessToken: text("accessToken"),
    refreshToken: text("refreshToken"),
    idToken: text("idToken"),
    accessTokenExpiresAt: timestamp("accessTokenExpiresAt", { withTimezone: true }),
    refreshTokenExpiresAt: timestamp("refreshTokenExpiresAt", { withTimezone: true }),
    scope: text("scope"),
    password: text("password"),
    createdAt: timestamp("createdAt", { withTimezone: true }).notNull().default(now),
    updatedAt: timestamp("updatedAt", { withTimezone: true }).notNull().default(now),
  },
  (table) => [index("idx_account_userId").on(table.userId)],
);

export const verifications = pgTable(
  "verification",
  {
    id: text("id").primaryKey(),
    identifier: text("identifier").notNull(),
    value: text("value").notNull(),
    expiresAt: timestamp("expiresAt", { withTimezone: true }).notNull(),
    createdAt: timestamp("createdAt", { withTimezone: true }).notNull().default(now),
    updatedAt: timestamp("updatedAt", { withTimezone: true }).notNull().default(now),
  },
  (table) => [index("idx_verification_identifier").on(table.identifier)],
);

export const activationTokens = pgTable(
  "activation_tokens",
  {
    id: text("id").primaryKey(),
    email: text("email").notNull(),
    token: text("token").notNull().unique(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    usedAt: timestamp("used_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(now),
  },
  (table) => [index("idx_activation_tokens_token").on(table.token)],
);

export const inviteRequests = pgTable(
  "invite_requests",
  {
    id: text("id").primaryKey(),
    email: text("email").notNull(),
    gettingStarted: text("getting_started").notNull(),
    helpWith: text("help_with"),
    locale: text("locale"),
    agreedTerms: boolean("agreed_terms").notNull(),
    betaUpdates: boolean("beta_updates").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(now),
  },
  (table) => [
    check(
      "invite_requests_getting_started_check",
      sql`${table.gettingStarted} IN ('maintain_github', 'local_or_other', 'new_to_beancount')`,
    ),
    uniqueIndex("idx_invite_requests_email_unique").on(sql`LOWER(${table.email})`),
  ],
);

export const workspaces = pgTable(
  "workspaces",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    storageKind: text("storage_kind", { enum: ["github", "ephemeral", "standalone"] }).notNull().default("github"),
    integrationStatus: text("integration_status").notNull().default("not_connected"),
    integrationStatusReason: text("integration_status_reason"),
    managementVersion: text("management_version").notNull().default(sql`replace(gen_random_uuid()::text, '-', '')`),
    managementEnabled: boolean("management_enabled").notNull().default(false),
    managementPreviewHash: text("management_preview_hash"),
    managementPreviewExpiresAt: timestamp("management_preview_expires_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(now),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().default(now),
  },
  (table) => [
    check("workspaces_storage_kind_check", sql`${table.storageKind} IN ('github', 'ephemeral', 'standalone')`),
    uniqueIndex("idx_workspaces_standalone").on(table.storageKind).where(sql`${table.storageKind} = 'standalone'`),
    uniqueIndex("idx_workspaces_id_storage_kind").on(table.id, table.storageKind),
    check(
      "workspaces_integration_status_check",
      sql`${table.integrationStatus} IN (
        'not_connected',
        'installing',
        'installed_unverified',
        'installed_verified',
        'repos_selected',
        'setting_up',
        'ready',
        'failed',
        'revoked',
        'suspended'
      )`,
    ),
  ],
);

export const workspaceMembers = pgTable(
  "workspace_members",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    role: text("role").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(now),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().default(now),
  },
  (table) => [
    check("workspace_members_role_check", sql`${table.role} IN ('owner')`),
    uniqueIndex("idx_workspace_members_user_owner")
      .on(table.userId)
      .where(sql`${table.role} = 'owner'`),
    uniqueIndex("idx_workspace_members_workspace_user").on(table.workspaceId, table.userId),
  ],
);

export const standaloneBindings = pgTable(
  "standalone_bindings",
  {
    storageKind: text("storage_kind").primaryKey().default("standalone"),
    workspaceId: text("workspace_id").notNull(),
    ownerUserId: text("owner_user_id").notNull(),
    sourceId: text("source_id").notNull(),
    branch: text("branch").notNull(),
    configVersion: text("config_version").notNull(),
  },
  (table) => [
    check("standalone_bindings_kind_check", sql`${table.storageKind} = 'standalone'`),
    check("standalone_bindings_source_check", sql`${table.sourceId} ~ '^sha256:[0-9a-f]{64}$'`),
    check("standalone_bindings_branch_check", sql`length(${table.branch}) BETWEEN 1 AND 255`),
    check("standalone_bindings_config_check", sql`${table.configVersion} ~ '^sha256:[0-9a-f]{64}$'`),
    uniqueIndex("idx_standalone_bindings_identity").on(
      table.workspaceId, table.ownerUserId, table.sourceId, table.branch, table.configVersion,
    ),
    foreignKey({
      name: "standalone_bindings_workspace_fkey",
      columns: [table.workspaceId, table.storageKind],
      foreignColumns: [workspaces.id, workspaces.storageKind],
    }),
    foreignKey({
      name: "standalone_bindings_owner_fkey",
      columns: [table.workspaceId, table.ownerUserId],
      foreignColumns: [workspaceMembers.workspaceId, workspaceMembers.userId],
    }),
  ],
);

export const conversations = pgTable(
  "conversations",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .default("default")
      .references(() => users.id),
    workspaceId: text("workspace_id").references(() => workspaces.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    tag: text("tag"),
    standaloneBindingId: text("standalone_binding_id"),
    hostedBindingId: text("hosted_binding_id"),
    accountWhitelist: jsonb("account_whitelist").$type<string[] | null>(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(now),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().default(now),
  },
  (table) => [
    index("idx_conversations_workspace_id").on(table.workspaceId),
    check("conversations_hosted_binding_check", sql`${table.hostedBindingId} IS NULL OR (
      ${table.workspaceId} IS NOT NULL AND ${table.standaloneBindingId} IS NULL
      AND ${table.hostedBindingId} ~ '^[0-9a-f]{64}$'
    )`),
  ],
);

export const conversationMessages = pgTable(
  "conversation_messages",
  {
    id: text("id").primaryKey(),
    conversationId: text("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    sequence: integer("sequence").notNull(),
    role: text("role").notNull(),
    blocks: jsonb("blocks").$type<Record<string, unknown>[]>().notNull().default(sql`'[]'::jsonb`),
    content: text("content"),
    source: text("source"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(now),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().default(now),
  },
  (table) => [
    check("conversation_messages_role_check", sql`${table.role} IN ('user', 'assistant', 'system', 'tool')`),
    check("conversation_messages_sequence_check", sql`${table.sequence} > 0`),
    uniqueIndex("idx_conversation_messages_sequence").on(table.conversationId, table.sequence),
    uniqueIndex("idx_conversation_messages_conversation_id").on(table.conversationId, table.id),
    index("idx_conversation_messages_conversation").on(table.conversationId),
  ],
);

export const conversationContext = pgTable("conversation_context", {
  conversationId: text("conversation_id")
    .primaryKey()
    .references(() => conversations.id, { onDelete: "cascade" }),
  pinnedInstructions: text("pinned_instructions"),
  durableBrief: text("durable_brief"),
  memoryFacts: jsonb("memory_facts").$type<Record<string, unknown>[]>().notNull().default(sql`'[]'::jsonb`),
  summaryText: text("summary_text"),
  summaryCoverageSequence: integer("summary_coverage_sequence").notNull().default(0),
  summaryRevision: integer("summary_revision").notNull().default(0),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(now),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().default(now),
});

export const workflows = pgTable(
  "workflows",
  {
    id: text("id").primaryKey(),
    conversationId: text("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    repositoryId: text("repository_id"),
    protocolMode: text("protocol_mode").notNull(),
    status: text("status").notNull().default("active"),
    createdByRunId: text("created_by_run_id"),
    supersededByWorkflowId: text("superseded_by_workflow_id"),
    metadata: jsonb("metadata").$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(now),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().default(now),
    completedAt: timestamp("completed_at", { withTimezone: true }),
  },
  (table) => [
    check("workflows_protocol_mode_check", sql`${table.protocolMode} = 'pending_action'`),
    check("workflows_status_check", sql`${table.status} IN ('active', 'completed', 'discarded', 'superseded', 'expired', 'failed')`),
    index("idx_workflows_conversation").on(table.conversationId),
    index("idx_workflows_workspace").on(table.workspaceId),
  ],
);

export const agentRuns = pgTable(
  "agent_runs",
  {
    id: text("id").primaryKey(),
    conversationId: text("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    workflowId: text("workflow_id").references(() => workflows.id, { onDelete: "set null" }),
    triggeringMessageId: text("triggering_message_id"),
    triggeringActionId: text("triggering_action_id"),
    afterPublication: text("after_publication").$type<"finished_on_publication" | "remaining_work">(),
    finalAssistantMessageId: text("final_assistant_message_id"),
    status: text("status").notNull(),
    phase: text("phase"),
    clientRequestId: text("client_request_id"),
    requestId: text("request_id"),
    agentVersion: text("agent_version"),
    promptVersion: text("prompt_version"),
    contextManifest: jsonb("context_manifest").$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
    failureCode: text("failure_code"),
    failureMessage: text("failure_message"),
    failureMetadata: jsonb("failure_metadata").$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
    startedAt: timestamp("started_at", { withTimezone: true }),
    endedAt: timestamp("ended_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(now),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().default(now),
  },
  (table) => [
    check("agent_runs_status_check", sql`${table.status} IN ('queued', 'running', 'succeeded', 'failed', 'cancelled')`),
    check("agent_runs_after_publication_check", sql`${table.afterPublication} IN ('finished_on_publication','remaining_work')`),
    foreignKey({
      name: "agent_runs_triggering_message_conversation_fkey",
      columns: [table.conversationId, table.triggeringMessageId],
      foreignColumns: [conversationMessages.conversationId, conversationMessages.id],
    }),
    foreignKey({
      name: "agent_runs_final_message_conversation_fkey",
      columns: [table.conversationId, table.finalAssistantMessageId],
      foreignColumns: [conversationMessages.conversationId, conversationMessages.id],
    }),
    index("idx_agent_runs_conversation").on(table.conversationId),
    index("idx_agent_runs_final_message").on(table.conversationId, table.finalAssistantMessageId)
      .where(sql`${table.finalAssistantMessageId} IS NOT NULL`),
    index("idx_agent_runs_workflow").on(table.workflowId),
    index("idx_agent_runs_request_id").on(table.requestId),
    uniqueIndex("idx_agent_runs_client_request")
      .on(table.conversationId, table.clientRequestId)
      .where(sql`${table.clientRequestId} IS NOT NULL`),
    uniqueIndex("idx_agent_runs_post_publication")
      .on(table.triggeringActionId)
      .where(sql`${table.agentVersion}='srv-post-publication'`),
    index("idx_agent_runs_post_queue")
      .on(table.createdAt)
      .where(sql`${table.agentVersion}='srv-post-publication' AND ${table.status} IN ('queued','running')`),
  ],
);

export const pendingActions = pgTable(
  "pending_actions",
  {
    id: text("id").primaryKey(),
    workflowId: text("workflow_id")
      .notNull()
      .references(() => workflows.id, { onDelete: "cascade" }),
    conversationId: text("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    repositoryId: text("repository_id"),
    creatingRunId: text("creating_run_id").references(() => agentRuns.id, { onDelete: "set null" }),
    supersedesActionId: text("supersedes_action_id"),
    actionType: text("action_type").notNull(),
    schemaVersion: text("schema_version").notNull(),
    protocolMode: text("protocol_mode").notNull().default("pending_action"),
    state: text("state").notNull().default("active"),
    idempotencyKey: text("idempotency_key").notNull(),
    resolutionIdempotencyKey: text("resolution_idempotency_key"),
    claimId: text("claim_id"),
    claimAttempt: integer("claim_attempt").notNull().default(0),
    claimedByUserId: text("claimed_by_user_id").references(() => users.id, { onDelete: "set null" }),
    opaquePayload: jsonb("opaque_payload").$type<Record<string, unknown>>().notNull(),
    payloadDigest: text("payload_digest").notNull(),
    integrityDigest: text("integrity_digest"),
    displaySummary: jsonb("display_summary").$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
    reviewManagementId: text("review_management_id"),
    reviewKind: text("review_kind"),
    reviewCounts: integer("review_counts").array(),
    baseHeadSha: text("base_head_sha"),
    resultReceipt: jsonb("result_receipt").$type<Record<string, unknown>>(),
    failureCode: text("failure_code"),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    claimedAt: timestamp("claimed_at", { withTimezone: true }),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
    standaloneDispatchedAt: timestamp("standalone_dispatched_at", { withTimezone: true }),
    hostedDispatchState: text("hosted_dispatch_state"),
    receiptPending: boolean("receipt_pending").notNull().default(false),
    reconciliationRequiredAt: timestamp("reconciliation_required_at", { withTimezone: true }),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(now),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().default(now),
  },
  (table) => [
    check("pending_actions_protocol_mode_check", sql`${table.protocolMode} = 'pending_action'`),
    check(
      "pending_actions_state_check",
      sql`${table.state} IN ('active', 'claimed', 'applying', 'applied', 'discarded', 'superseded', 'expired', 'failed')`,
    ),
    uniqueIndex("idx_pending_actions_idempotency").on(table.workflowId, table.idempotencyKey),
    index("idx_pending_actions_conversation").on(table.conversationId),
    index("idx_pending_actions_workspace").on(table.workspaceId),
    index("idx_pending_actions_state_expires").on(table.state, table.expiresAt),
    index("idx_pending_actions_receipt").on(table.resolvedAt, table.id).where(sql`${table.receiptPending}`),
  ],
);

export const workflowEvents = pgTable(
  "workflow_events",
  {
    id: text("id").primaryKey(),
    workflowId: text("workflow_id")
      .notNull()
      .references(() => workflows.id, { onDelete: "cascade" }),
    pendingActionId: text("pending_action_id").references(() => pendingActions.id, { onDelete: "set null" }),
    agentRunId: text("agent_run_id").references(() => agentRuns.id, { onDelete: "set null" }),
    sequence: integer("sequence").notNull(),
    eventType: text("event_type").notNull(),
    actorType: text("actor_type").notNull(),
    actorId: text("actor_id"),
    metadata: jsonb("metadata").$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(now),
  },
  (table) => [
    check("workflow_events_sequence_check", sql`${table.sequence} > 0`),
    uniqueIndex("idx_workflow_events_sequence").on(table.workflowId, table.sequence),
    index("idx_workflow_events_workflow").on(table.workflowId),
    index("idx_workflow_events_pending_action").on(table.pendingActionId),
  ],
);

export const agentRunToolDetails = pgTable(
  "agent_run_tool_details",
  {
    runId: text("run_id").primaryKey().references(() => agentRuns.id, { onDelete: "cascade" }),
    details: json("details").$type<unknown[]>().notNull(),
  },
  (table) => [
    check("agent_run_tool_details_bounds", sql`json_typeof(${table.details}) = 'array'
      AND json_array_length(${table.details}) BETWEEN 1 AND 32
      AND octet_length(${table.details}::text) <= 131072`),
  ],
);

export const agentRunActivities = pgTable(
  "agent_run_activities",
  {
    id: text("id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .references(() => agentRuns.id, { onDelete: "cascade" }),
    eventId: text("event_id").notNull(),
    sequence: integer("sequence").notNull(),
    category: text("category").notNull(),
    state: text("state").notNull(),
    phase: text("phase"),
    actor: text("actor"),
    taskIdentifier: text("task_identifier"),
    visibility: text("visibility").notNull().default("internal"),
    displayKey: text("display_key"),
    displayArgs: jsonb("display_args").$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
    safeDetailSummary: text("safe_detail_summary"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(now),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().default(now),
  },
  (table) => [
    check("agent_run_activities_sequence_check", sql`${table.sequence} > 0`),
    check("agent_run_activities_visibility_check", sql`${table.visibility} IN ('internal', 'timeline', 'details')`),
    uniqueIndex("idx_agent_run_activities_sequence").on(table.runId, table.sequence),
    uniqueIndex("idx_agent_run_activities_event").on(table.runId, table.eventId),
    index("idx_agent_run_activities_run").on(table.runId),
  ],
);

export const usageEvents = pgTable(
  "usage_events",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    workspaceId: text("workspace_id").references(() => workspaces.id, { onDelete: "set null" }),
    conversationId: text("conversation_id").references(() => conversations.id, { onDelete: "set null" }),
    agentRunId: text("agent_run_id").references(() => agentRuns.id, { onDelete: "set null" }),
    requestId: text("request_id"),
    eventType: text("event_type").notNull(),
    quantity: integer("quantity"),
    unit: text("unit").notNull(),
    model: text("model"),
    status: text("status").notNull(),
    metadata: jsonb("metadata").$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(now),
  },
  (table) => [
    check("usage_events_quantity_check", sql`${table.quantity} IS NULL OR ${table.quantity} >= 0`),
    index("idx_usage_events_user_time").on(table.userId, table.createdAt),
    index("idx_usage_events_workspace_time").on(table.workspaceId, table.createdAt),
    index("idx_usage_events_type_time").on(table.eventType, table.createdAt),
    index("idx_usage_events_request_id").on(table.requestId),
  ],
);

export const githubInstallations = pgTable(
  "github_installations",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id").references(() => workspaces.id, { onDelete: "cascade" }),
    installationId: bigint("installation_id", { mode: "number" }),
    githubAccountId: bigint("github_account_id", { mode: "number" }),
    githubAccountLogin: text("github_account_login"),
    authorizedGithubUserId: bigint("authorized_github_user_id", { mode: "number" }),
    userPermission: text("user_permission", { enum: ["read", "write"] }),
    targetType: text("target_type"),
    repositorySelection: text("repository_selection"),
    permissions: jsonb("permissions").$type<Record<string, unknown>>(),
    status: text("status").notNull().default("active"),
    suspendedAt: timestamp("suspended_at", { withTimezone: true }),
    lastCheckStatus: text("last_check_status").notNull().default("unchecked"),
    lastCheckReason: text("last_check_reason"),
    lastCheckedAt: timestamp("last_checked_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(now),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().default(now),
  },
  (table) => [
    check("github_installations_status_check", sql`${table.status} IN ('active', 'suspended', 'deleted')`),
    check("github_installations_last_check_status_check", sql`${table.lastCheckStatus} IN ('unchecked', 'healthy', 'app_removed', 'suspended', 'repository_access_removed', 'unavailable')`),
    index("idx_gh_install_workspace_id").on(table.workspaceId),
    uniqueIndex("idx_gh_install_workspace_installation")
      .on(table.workspaceId, table.installationId)
      .where(sql`${table.workspaceId} IS NOT NULL AND ${table.installationId} IS NOT NULL`),
  ],
);

export const githubIdentities = pgTable(
  "github_identities",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    githubUserId: bigint("github_user_id", { mode: "number" }).notNull(),
    verificationId: text("verification_id").default(sql`replace(gen_random_uuid()::text, '-', '')`),
    login: text("login").notNull(),
    avatarUrl: text("avatar_url"),
    accessToken: text("access_token"),
    refreshToken: text("refresh_token"),
    tokenExpiresAt: timestamp("token_expires_at", { withTimezone: true }),
    scope: text("scope"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(now),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().default(now),
  },
  (table) => [uniqueIndex("idx_github_identities_user_github").on(table.userId, table.githubUserId)],
);

export const githubRepositories = pgTable(
  "github_repositories",
  {
    id: text("id").primaryKey(),
    installationId: text("installation_id")
      .notNull()
      .references(() => githubInstallations.id, { onDelete: "cascade" }),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    repoId: bigint("repo_id", { mode: "number" }).notNull(),
    fullName: text("full_name").notNull(),
    owner: text("owner").notNull(),
    defaultBranch: text("default_branch"),
    private: boolean("private").notNull().default(true),
    enabledStatus: text("enabled_status").notNull().default("disabled"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(now),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().default(now),
  },
  (table) => [
    check(
      "github_repositories_enabled_status_check",
      sql`${table.enabledStatus} IN ('enabled', 'disabled', 'removed')`,
    ),
    uniqueIndex("idx_github_repositories_workspace_repo").on(table.workspaceId, table.repoId),
    uniqueIndex("idx_github_repositories_one_enabled")
      .on(table.workspaceId)
      .where(sql`${table.enabledStatus} = 'enabled'`),
  ],
);

export const onboardingSessions = pgTable(
  "onboarding_sessions",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    state: text("state").notNull().unique(),
    status: text("status").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(now),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().default(now),
  },
  (table) => [
    check("onboarding_sessions_status_check", sql`${table.status} IN ('installing', 'consumed', 'expired', 'failed')`),
    index("idx_onboarding_sessions_workspace").on(table.workspaceId),
  ],
);

export const workspaceLedgerConfigs = pgTable(
  "workspace_ledger_configs",
  {
    workspaceId: text("workspace_id")
      .primaryKey()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    repositoryId: text("repository_id")
      .notNull()
      .references(() => githubRepositories.id, { onDelete: "cascade" }),
    readRevision: text("read_revision"),
    beancountEntryPath: text("beancount_entry_path"),
    sidecarMainPath: text("sidecar_main_path"),
    sidecarWriteDir: text("sidecar_write_dir"),
    setupStatus: text("setup_status").notNull().default("not_started"),
    validationStatus: text("validation_status"),
    validatedHeadSha: text("validated_head_sha"),
    validationErrorCode: text("validation_error_code"),
    validatedAt: timestamp("validated_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(now),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().default(now),
  },
  (table) => [
    check(
      "workspace_ledger_configs_setup_status_check",
      sql`${table.setupStatus} IN ('not_started', 'active', 'completed', 'cancelled', 'abandoned', 'failed', 'stale')`,
    ),
  ],
);

export const ledgerSetupAttempts = pgTable(
  "ledger_setup_attempts",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    repositoryId: text("repository_id")
      .notNull()
      .references(() => githubRepositories.id, { onDelete: "cascade" }),
    status: text("status").notNull(),
    stage: text("stage").notNull(),
    selectedEntryPath: text("selected_entry_path"),
    sidecarMainPath: text("sidecar_main_path"),
    sidecarWriteDir: text("sidecar_write_dir"),
    expectedHeadSha: text("expected_head_sha"),
    validatedHeadSha: text("validated_head_sha"),
    lastErrorCode: text("last_error_code"),
    discoveryResult: jsonb("discovery_result").$type<Record<string, unknown>>(),
    previewResult: jsonb("preview_result").$type<Record<string, unknown>>(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(now),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().default(now),
    completedAt: timestamp("completed_at", { withTimezone: true }),
  },
  (table) => [
    check(
      "ledger_setup_attempts_status_check",
      sql`${table.status} IN ('active', 'completed', 'cancelled', 'abandoned', 'failed', 'stale')`,
    ),
    uniqueIndex("idx_ledger_setup_attempts_one_active")
      .on(table.workspaceId)
      .where(sql`${table.status} = 'active'`),
    index("idx_ledger_setup_attempts_workspace").on(table.workspaceId),
  ],
);

/** A connection pins either a GitHub repository or one exact standalone binding. */
export const mcpConnections = pgTable(
  "mcp_connections",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    workspaceId: text("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
    repositoryId: text("repository_id").references(() => githubRepositories.id, { onDelete: "cascade" }),
    standaloneSourceId: text("standalone_source_id"),
    branch: text("branch").notNull(),
    configRevision: text("config_revision").notNull(),
    resource: text("resource").notNull().unique(),
    label: text("label"),
    status: text("status").notNull().default("active"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(now),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().default(now),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
  },
  (table) => [
    check("mcp_connections_status_check", sql`${table.status} IN ('active', 'revoked')`),
    check("mcp_connections_source_check", sql`(${table.repositoryId} IS NULL) <> (${table.standaloneSourceId} IS NULL)`),
    foreignKey({
      name: "mcp_connections_standalone_fkey",
      columns: [table.workspaceId, table.userId, table.standaloneSourceId, table.branch, table.configRevision],
      foreignColumns: [
        standaloneBindings.workspaceId, standaloneBindings.ownerUserId, standaloneBindings.sourceId,
        standaloneBindings.branch, standaloneBindings.configVersion,
      ],
    }),
    index("idx_mcp_connections_user").on(table.userId),
    index("idx_mcp_connections_workspace").on(table.workspaceId),
    index("idx_mcp_connections_repository").on(table.repositoryId),
  ],
);

export const mcpDeveloperTokens = pgTable(
  "mcp_developer_tokens",
  {
    id: text("id").primaryKey(),
    connectionId: text("connection_id").notNull().references(() => mcpConnections.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull().unique(),
    tokenPrefix: text("token_prefix").notNull(),
    scopes: text("scopes").array().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(now),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
  },
  (table) => [index("idx_mcp_developer_tokens_connection").on(table.connectionId)],
);

/** Hosted reviews are encrypted in PostgreSQL. Standalone bodies stay in memory. */
export const mcpProposals = pgTable(
  "mcp_proposals",
  {
    id: text("id").primaryKey(),
    ownerUserId: text("owner_user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    connectionId: text("connection_id").notNull(),
    workspaceId: text("workspace_id").notNull(),
    repositoryId: text("repository_id").notNull(),
    branch: text("branch").notNull(),
    configRevision: text("config_revision").notNull(),
    baseHeadSha: text("base_head_sha").notNull(),
    actionType: text("action_type").notNull(),
    schemaVersion: text("schema_version").notNull(),
    state: text("state").notNull().default("active"),
    payloadDigest: text("payload_digest").notNull(),
    integrityDigest: text("integrity_digest").notNull(),
    payloadStorage: text("payload_storage", { enum: ["hosted", "memory"] }).notNull().default("hosted"),
    reviewManagementId: text("review_management_id"),
    reviewKind: text("review_kind"),
    reviewCounts: integer("review_counts").array(),
    reviewIssuer: text("review_issuer"),
    encryptedPayload: text("encrypted_payload"),
    encryptionKeyVersion: text("encryption_key_version").notNull(),
    approvalIdempotencyKey: text("approval_idempotency_key"),
    approvedByUserId: text("approved_by_user_id").references(() => users.id, { onDelete: "set null" }),
    approvedAt: timestamp("approved_at", { withTimezone: true }),
    rejectionReason: text("rejection_reason"),
    failureCode: text("failure_code"),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    terminalAt: timestamp("terminal_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(now),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().default(now),
  },
  (table) => [
    check("mcp_proposals_state_check", sql`${table.state} IN ('active','queued','dispatching','succeeded','rejected','expired','invalidated','failed','reconciliation_required')`),
    check("mcp_proposals_payload_storage_check", sql`${table.payloadStorage} = 'hosted' OR (${table.payloadStorage} = 'memory' AND ${table.encryptedPayload} IS NULL)`),
    index("idx_mcp_proposals_owner_state").on(table.ownerUserId, table.state),
    index("idx_mcp_proposals_binding").on(table.connectionId, table.state),
    index("idx_mcp_proposals_expiry").on(table.state, table.expiresAt),
  ],
);

export const mcpOperations = pgTable(
  "mcp_operations",
  {
    id: text("id").primaryKey(),
    proposalId: text("proposal_id").notNull().unique().references(() => mcpProposals.id, { onDelete: "cascade" }),
    ownerUserId: text("owner_user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    state: text("state").notNull().default("queued"),
    idempotencyKey: text("idempotency_key").notNull(),
    requestId: text("request_id"),
    attempt: integer("attempt").notNull().default(0),
    leaseId: text("lease_id"),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
    dispatchStartedAt: timestamp("dispatch_started_at", { withTimezone: true }),
    receipt: jsonb("receipt").$type<Record<string, unknown> | null>(),
    failureCode: text("failure_code"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(now),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().default(now),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
  },
  (table) => [
    check("mcp_operations_state_check", sql`${table.state} IN ('queued','dispatching','succeeded','failed','reconciliation_required','cancelled')`),
    uniqueIndex("idx_mcp_operations_owner_idempotency").on(table.ownerUserId, table.idempotencyKey),
    index("idx_mcp_operations_queue").on(table.state, table.leaseExpiresAt),
    index("idx_mcp_operations_owner").on(table.ownerUserId, table.createdAt),
  ],
);

export const workspaceActivity = pgTable("workspace_activity", {
  id: uuid("id").primaryKey(),
  eventKey: text("event_key").notNull().unique(),
  userId: text("user_id").notNull(),
  workspaceId: text("workspace_id").notNull(),
  actorId: text("actor_id").notNull(),
  eventType: text("event_type").notNull(),
  outcome: text("outcome").notNull(),
  requestId: text("request_id"),
  referenceId: text("reference_id"),
  revision: text("revision"),
  occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull().default(now),
}, (table) => [
  check("workspace_activity_type_check", sql`${table.eventType} IN ('github_check','mcp_connection','publication','ledger_access')`),
  check("workspace_activity_outcome_check", sql`${table.outcome} IN ('healthy','recovered','app_removed','suspended','access_removed','unavailable','connected','revoked','published','read_only','installed','adopted','disabled')`),
  check("workspace_activity_revision_check", sql`${table.revision} IS NULL OR ${table.revision} ~ '^[a-fA-F0-9]{40}$'`),
  index("workspace_activity_owner_recent_idx").on(table.userId, table.occurredAt.desc(), table.id.desc()),
  index("workspace_activity_workspace_recent_idx").on(table.workspaceId, table.occurredAt.desc(), table.id.desc()),
  index("workspace_activity_retention_idx").on(table.occurredAt),
]);

export type User = typeof users.$inferSelect;
export type Session = typeof sessions.$inferSelect;
export type Account = typeof accounts.$inferSelect;
export type Workspace = typeof workspaces.$inferSelect;
export type Conversation = typeof conversations.$inferSelect;
export type ConversationMessage = typeof conversationMessages.$inferSelect;
export type ConversationContext = typeof conversationContext.$inferSelect;
export type Workflow = typeof workflows.$inferSelect;
export type PendingAction = typeof pendingActions.$inferSelect;
export type WorkflowEvent = typeof workflowEvents.$inferSelect;
export type AgentRun = typeof agentRuns.$inferSelect;
export type AgentRunActivity = typeof agentRunActivities.$inferSelect;
export type McpConnection = typeof mcpConnections.$inferSelect;
export type McpDeveloperToken = typeof mcpDeveloperTokens.$inferSelect;
export type McpProposal = typeof mcpProposals.$inferSelect;
export type McpOperation = typeof mcpOperations.$inferSelect;
