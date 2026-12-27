import type { ModelSelection } from './models'
import { apiFetch, BASE } from './http'

export const GUIDE_VERSION = 3

export interface GuideChange {
  action: 'add' | 'replace' | 'remove' | 'clear'
  before?: string | null
  after?: string | null
  old_digest: string | null
  new_digest: string | null
  created: boolean
  deleted: boolean
}

export function asGuideChange(value: unknown): GuideChange | undefined {
  const change = value as GuideChange | null
  const text = (s?: string | null) => typeof s === 'string' && !!s.trim()
  if (!change || typeof change.created !== 'boolean' || typeof change.deleted !== 'boolean') return
  const { action, before, after } = change
  if (action === 'add' && !before && text(after) && !change.deleted) return change
  if (action === 'replace' && text(before) && text(after) && !change.deleted && !change.created) return change
  if (action === 'clear' && (!before || text(before)) && !after && change.deleted && !change.created) return change
  if (action === 'remove' && text(before) && !after && !change.created) return change
}

export type GuideState = { state: 'unsupported'; csrf_token: string }
  | { state: 'available'; csrf_token: string; choice: ModelSelection; domain: string; model: string; binding: string }

export interface GuideClient { csrf: string; binding: string; choice: ModelSelection }
export interface GuideReview {
  review_id: string
  guide: GuideChange
  diff?: string
}
export type GuideEvent = ({ status: 'pending' | 'applied' } & GuideReview)
  | { status: 'unchanged' | 'unknown' | 'skipped' }
export type GuideDecision = 'approve' | 'discard' | 'undo'
export type GuideResult = { status: 'applied'; review_id?: string }
  | { status: 'discarded' | 'unknown' | 'unchanged' | 'stale' }
export interface GuideDocument {
  state: 'available' | 'absent' | 'rejected'
  editable: boolean
  binding: string
  head_sha: string
  csrf_token: string
  text: string
}

// Concurrent model and ledger reads may have raced to issue the initial cookie.
export function guideCsrf(fallback: string) {
  return typeof document === 'undefined' ? fallback
    : document.cookie?.split('; ').find(part => part.startsWith('mcp_csrf='))?.slice(9) || fallback
}

async function request(path: string, signal: AbortSignal, post?: { csrf: string; body: object }) {
  const response = await apiFetch(`${BASE}/models/guide${path}`, {
    credentials: 'include', signal, cache: 'no-store', redirect: 'error', referrerPolicy: 'origin',
    ...(post && {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': guideCsrf(post.csrf) },
      body: JSON.stringify(post.body),
    }),
  })
  if (post && (response.status === 409 || response.status === 410)) return { status: 'stale' }
  if (!response.ok) throw new Error('guide_unavailable')
  return response.json()
}

export async function fetchGuide(conversationId: string | null, signal: AbortSignal): Promise<GuideState> {
  const data = await request(conversationId ? '?conversation_id=' + encodeURIComponent(conversationId) : '', signal)
  // Older servers may publish a suggestion without explicit adoption.
  if (!data?.csrf_token || data.version !== GUIDE_VERSION ||
      !['available', 'unsupported'].includes(data.state)) throw new Error('guide_unavailable')
  const { state, domain, model, csrf_token, binding } = data
  if (state === 'unsupported') return { state, csrf_token }
  const { id, revision } = data.choice ?? {}
  if (!id || !revision || typeof id !== 'string' || typeof revision !== 'string' ||
      typeof binding !== 'string' || !/^[0-9a-f]{64}$/.test(binding) ||
      typeof model !== 'string' || typeof domain !== 'string' || !model || !domain) throw new Error('guide_unavailable')
  return { state, domain, model, csrf_token, binding, choice: { id, revision } }
}

export async function fetchGuideDocument(signal: AbortSignal): Promise<GuideDocument> {
  const data = await request('/document', signal)
  if (!data?.csrf_token || !data.binding || !data.head_sha ||
      !(data.state === 'absent' || data.state === 'rejected' || (data.state === 'available' && typeof data.text === 'string'))) {
    throw new Error('guide_unavailable')
  }
  const { state, binding, head_sha, csrf_token } = data
  return { state, binding, head_sha, csrf_token, editable: state !== 'rejected' && data.editable === true,
    text: state === 'available' ? data.text : '' }
}

async function mutate(path: string, csrf: string, body: object, signal: AbortSignal): Promise<GuideResult> {
  const result = await request(path, signal, { csrf, body })
  if (result?.status === 'applied') {
    return { status: 'applied', review_id: typeof result.review_id === 'string' ? result.review_id : undefined }
  }
  if (['discarded', 'unchanged', 'stale'].includes(result?.status)) return { status: result.status }
  return { status: 'unknown' }
}

export async function clearGuide(doc: GuideDocument, signal: AbortSignal) {
  if (!doc.editable || doc.state !== 'available') throw new Error('guide_unavailable')
  return mutate('/document', doc.csrf_token, {
    action: 'clear', binding: doc.binding, expected_head_sha: doc.head_sha,
  }, signal)
}

export function decideGuide(csrf: string, reviewId: string, decision: GuideDecision, signal: AbortSignal) {
  return mutate('/review', csrf, { review_id: reviewId, decision }, signal)
}
