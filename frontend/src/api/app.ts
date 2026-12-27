import { ledgerStatuses, type AppFeatureFlags, type AppMode, type AppOrigins, type StandaloneWorkspace } from './contracts/app'
import { apiFetch, BASE, parseJsonResponse } from './http'

export async function getAppFeatureFlags(): Promise<AppFeatureFlags> {
  const res = await apiFetch(`${BASE}/app/feature-flags`, { credentials: 'include' })
  return parseJsonResponse<AppFeatureFlags>(res)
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
