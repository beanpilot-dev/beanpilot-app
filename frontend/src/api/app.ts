import {
  ledgerStatuses, type AppFeatureFlags, type AppMode, type AppOrigins, type StandaloneWorkspace,
  type WorkspaceCapabilities,
} from './contracts/app'
import { apiFetch, ApiResponseError, BASE, parseJsonResponse } from './http'
import { isGuest } from '../runtime'

export async function getAppFeatureFlags(signal?: AbortSignal): Promise<AppFeatureFlags> {
  const res = await apiFetch(`${BASE}/app/feature-flags`, { credentials: 'include', signal })
  return parseJsonResponse<AppFeatureFlags>(res)
}

export async function getWorkspaceCapabilities(standalone: boolean, signal: AbortSignal): Promise<WorkspaceCapabilities> {
  // The guest trial can replay the seeded conversation without its optional inspector.
  if (isGuest()) {
    const flags = await getAppFeatureFlags(signal).catch(error => {
      if (signal.aborted || (error instanceof ApiResponseError && [401, 403].includes(error.status))) throw error
      return null
    })
    return {
      canCreateConversation: true, canReadConversations: true, canManageConnections: false,
      showContextInspector: flags?.showContextInspector === true, enableChatAttachments: false,
    }
  }

  const res = await apiFetch(`${BASE}/app/capabilities`, {
    credentials: 'include', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer', signal,
  })
  // Only a missing endpoint permits legacy detection. Never downgrade an auth failure.
  if (res.status === 404) {
    const flags = standalone ? null : await getAppFeatureFlags(signal)
    return {
      canCreateConversation: !standalone, canReadConversations: !standalone,
      canManageConnections: true, legacyMcpDetection: true,
      showContextInspector: flags?.showContextInspector === true,
      enableChatAttachments: flags?.enableChatAttachments === true,
    }
  }

  const { canCreateConversation, canReadConversations, canManageConnections,
    hasModelSettings, canManageModels, hasBuiltinModel, canApprove,
    showContextInspector, enableChatAttachments } = await parseJsonResponse<WorkspaceCapabilities>(res)
  if ([canCreateConversation, canReadConversations, canManageConnections, showContextInspector, enableChatAttachments]
    .some(value => typeof value !== 'boolean')) {
    throw new Error('Invalid workspace capabilities')
  }
  const models = { canManageModels, hasBuiltinModel, canApprove, hasModelSettings }
  if (Object.values(models).some(value => value !== undefined && typeof value !== 'boolean')) {
    throw new Error('Invalid model capabilities')
  }
  // Old owner installations only expose MCP. Explicit model capabilities
  // permit history even after a credential is removed.
  const supportsChat = !standalone || hasModelSettings === true
  return {
    ...models,
    canCreateConversation: supportsChat && canCreateConversation,
    canReadConversations: supportsChat && canReadConversations,
    canManageConnections,
    showContextInspector: !standalone && showContextInspector,
    enableChatAttachments: !standalone && enableChatAttachments,
  }
}

export async function getAppOrigins(): Promise<AppOrigins> {
  const res = await apiFetch(`${BASE}/app/origins`, {
    credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', cache: 'no-store',
  })
  return parseJsonResponse<AppOrigins>(res)
}

// Resolve the deployment before mounting any hosted session, GitHub or chat hooks.
// Guests are initialized by the guest shell and never use this endpoint.
export async function getAppMode(): Promise<AppMode> {
  const res = await apiFetch(`${BASE}/app/mode`, {
    credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', cache: 'no-store',
  })
  const value = await parseJsonResponse<AppMode>(res)
  if (value.mode === 'hosted' || (value.mode === 'standalone' && typeof value.initialized === 'boolean')) {
    return value
  }
  throw new Error('Invalid application mode')
}

export async function getStandaloneWorkspace(signal: AbortSignal): Promise<StandaloneWorkspace> {
  const res = await apiFetch(`${BASE}/app/standalone-workspace`, {
    credentials: 'include', redirect: 'error', referrerPolicy: 'no-referrer', cache: 'no-store', signal,
  })
  const value = await parseJsonResponse<StandaloneWorkspace>(res)
  if (!ledgerStatuses.includes(value.status) || !value.branch || typeof value.branch !== 'string'
    || typeof value.request_id !== 'string') {
    throw new Error('Invalid workspace status')
  }
  return value
}
