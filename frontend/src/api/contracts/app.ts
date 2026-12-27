export interface AppFeatureFlags {
  showContextInspector: boolean
  enableChatAttachments: boolean
}

export interface WorkspaceCapabilities extends AppFeatureFlags {
  canCreateConversation: boolean
  canReadConversations: boolean
  canManageConnections: boolean
  hasModelSettings?: boolean
  canManageModels?: boolean
  hasBuiltinModel?: boolean
  canApprove?: boolean
  // Only for old servers where /mcp/ledger determined whether MCP was enabled.
  legacyMcpDetection?: true
}

export interface AppOrigins {
  appOrigin: string
  siteOrigin: string | null
}

export type AppMode = { mode: 'hosted' } | { mode: 'standalone'; initialized: boolean }

export const ledgerStatuses = [
  'ready', 'branch_unavailable', 'layout_invalid', 'sidecar_missing',
  'ledger_invalid', 'binding_changed', 'runtime_unavailable',
] as const

export interface StandaloneWorkspace {
  status: typeof ledgerStatuses[number]
  branch: string
  request_id: string
}
