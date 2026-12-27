import { apiFetch, BASE } from './http'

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

export interface GuideState {
  state: 'available' | 'absent' | 'rejected' | 'unsupported'
  digest?: string
  model_id?: string
  domain?: string
  model?: string
  binding?: string
  remembered: boolean
  csrf_token: string
}

export type GuideMode = 'off' | 'session' | 'always'
export interface GuideConsent {
  digest: string
  model_id: string
  binding: string
  mode: Exclude<GuideMode, 'off'>
}
export interface GuideClient {
  csrf: string
  consent?: GuideConsent
}

export interface GuideGrant {
  csrf: string
  consent: GuideConsent
}

export interface GuideReview {
  review_id: string
  guide: GuideChange
  diff?: string
}
export type GuideDecision = 'approve' | 'discard' | 'undo'
export type GuideResult = { status: 'applied'; remembered?: boolean }
  | { status: 'discarded' | 'unknown' | 'unchanged' | 'stale' }
  | ({ status: 'pending' } & GuideReview)

export function grantFor(data: GuideState | null, mode: GuideMode): GuideGrant | undefined {
  if (!data || mode === 'off' || data.state !== 'available') return
  const { digest, binding, model_id, csrf_token: csrf, domain, model } = data
  if (!digest || !binding || !model_id || !csrf || !domain || !model) return
  return { csrf, consent: { digest, binding, model_id, mode } }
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
  if (path === '/review' && (response.status === 409 || response.status === 410)) return { status: 'stale' }
  if (!response.ok) throw new Error('guide_unavailable')
  return response.json()
}

export async function fetchGuide(id: string | null, signal: AbortSignal): Promise<GuideState> {
  const data = await request(id ? '?conversation_id=' + encodeURIComponent(id) : '', signal)
  if (!data?.csrf_token || !['available', 'absent', 'rejected', 'unsupported'].includes(data.state)
    || typeof data.remembered !== 'boolean') throw new Error('guide_unavailable')
  // Only consent metadata belongs here. Never forward a raw ledger document.
  const { state, digest, model_id, domain, model, binding, remembered, csrf_token } = data
  return { state, digest, model_id, domain, model, binding, remembered, csrf_token }
}

export async function saveGuideConsent(id: string | null, data: GuideState, enabled: boolean, signal: AbortSignal) {
  const next = enabled ? grantFor(data, 'always')?.consent : { mode: 'off' }
  if (!next) throw new Error('guide_unavailable')
  const result = await request('', signal, {
    csrf: data.csrf_token, body: { conversation_id: id ?? undefined, ...next },
  })
  if (result?.ok !== true) throw new Error('guide_unavailable')
}

export async function decideGuide(csrf: string, reviewId: string, decision: GuideDecision, remember: boolean, signal: AbortSignal): Promise<GuideResult> {
  const result = await request('/review', signal, {
    csrf, body: { review_id: reviewId, decision, ...(decision === 'approve' && { remember }) },
  })
  if (result?.status === 'pending' && typeof result.review_id === 'string' && result.review_id) {
    const guide = asGuideChange(result.guide)
    if (guide) return { status: 'pending', review_id: result.review_id, guide, diff: typeof result.diff === 'string' ? result.diff : undefined }
  }
  if (result?.status === 'applied') return { status: 'applied', remembered: result.remembered === true }
  if (['discarded', 'unchanged', 'stale'].includes(result?.status)) return { status: result.status }
  return { status: 'unknown' }
}
