import { isGuest, isOwnerRuntime } from '../runtime'
import { demoFetch } from './demo'

const ownerEpochHeader = 'x-beanpilot-owner-epoch'
let ownerEpoch: string | null = null
let staleOwner = false

// Keep the first authenticated identity for the lifetime of this document.
// A stale tab must never adopt the new cookie and submit its old drafts.
export function ownerBindingKey(): string {
  return ownerEpoch ?? 'standalone'
}

export const apiFetch: typeof fetch = isGuest() ? demoFetch : async (input, init) => {
  if (!isOwnerRuntime()) return globalThis.fetch(input, init)
  if (staleOwner) throw new Error('Owner session changed')
  const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
  if (ownerEpoch) headers.set(ownerEpochHeader, ownerEpoch)
  const response = await globalThis.fetch(input, { ...init, headers, redirect: 'error' })
  const epoch = response.headers.get(ownerEpochHeader)
  if (staleOwner) throw new Error('Owner session changed')
  // A rejected provider key also returns 401, with the original session tag.
  if (ownerEpoch && (epoch ? ownerEpoch !== epoch : response.status === 401)) {
    staleOwner = true
    document.documentElement.inert = true
    window.location.reload()
    throw new Error('Owner session changed')
  }
  if (!ownerEpoch && epoch) ownerEpoch = epoch
  return response
}

export const BASE = isGuest() ? '/api' : (import.meta.env.VITE_API_BASE ?? '/api')

// Parallel authenticated reads can race to issue the initial cookie. Use its
// current value for decisions, falling back only to a server-issued token.
export function browserCsrf(fallback = '') {
  return typeof document === 'undefined' ? fallback
    : document.cookie?.split('; ').find(part => part.startsWith('mcp_csrf='))?.slice(9) || fallback
}

export class ApiResponseError<T = unknown> extends Error {
  readonly status: number
  readonly data: T | null

  constructor(message: string, status: number, data: T | null) {
    super(message)
    this.name = 'ApiResponseError'
    this.status = status
    this.data = data
  }
}

export async function readErrorDetail(res: Response): Promise<string> {
  const text = await res.text().catch(() => '')
  if (!text) return `HTTP ${res.status}`
  try {
    const parsed = JSON.parse(text) as { detail?: string; request_id?: string }
    return formatErrorMessage(parsed.detail ?? `HTTP ${res.status}`, parsed.request_id)
  } catch {
    return `HTTP ${res.status}`
  }
}

export function formatErrorMessage(message: string, requestId?: string): string {
  return requestId ? `${message} (reference ${requestId})` : message
}

export async function parseJsonResponse<T>(res: Response): Promise<T> {
  const data = await res.json().catch(() => null) as T | null
  if (!data) {
    throw new ApiResponseError(`HTTP ${res.status}`, res.status, null)
  }
  if (!res.ok) {
    throw new ApiResponseError(messageFromResponse(data, res.status), res.status, data)
  }
  return data
}

function messageFromResponse(data: unknown, status: number): string {
  if (data && typeof data === 'object') {
    const record = data as Record<string, unknown>
    const detail = typeof record.detail === 'string' ? record.detail : null
    const message = typeof record.message === 'string' ? record.message : null
    const requestId = typeof record.request_id === 'string' ? record.request_id : undefined
    const error = record.error && typeof record.error === 'object' ? record.error as Record<string, unknown> : null
    const errorMessage = typeof error?.message === 'string' ? error.message : null
    return formatErrorMessage(detail ?? message ?? errorMessage ?? `HTTP ${status}`, requestId)
  }
  return `HTTP ${status}`
}

export function publicApiBase(): string {
  return BASE
}
