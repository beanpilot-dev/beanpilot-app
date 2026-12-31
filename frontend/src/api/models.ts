import { apiFetch, BASE } from './http'
import { t } from '../i18n'

export interface ModelTarget {
  provider: string
  model: string
  domain: string
  name?: string
  direct?: boolean
}

export type ModelProvider = Omit<ModelTarget, 'model'> & { models?: string[]; recipient_id?: string }

export interface ModelChoice extends ModelTarget {
  source: 'builtin' | 'personal'
  id: string
  available: boolean
}

export interface ModelSelection {
  id: string
  revision: string
}

export interface ModelSettings {
  csrf_token: string
  catalog: ModelTarget[]
  custom_model_providers?: ModelProvider[]
  personal: { provider: string; model: string; version: string; available: boolean } | null
  choices: ModelChoice[]
  default_id: string | null
  selected: ModelChoice | null
  revision: string
  can_manage: boolean
  publication_pending?: boolean
  walkthrough?: boolean
}

interface Verification { provider: string; model: string; key: string }
interface Changes {
  verify: Verification & { recipient_id?: string }
  save: Verification & { proof: string; version: string | null }
  remove: { version: string }
  default: ModelSelection
  switch: ModelSelection & { conversation_id: string; confirm: true }
}

// Do not propagate server text, request bodies or arbitrary provider errors.
export function modelError(code?: string): string {
  switch (code) {
    case 'model_text_attachments_only': return t('model.textOnly')
    case 'MODEL_AUTH_FAILED':
    case 'model_unauthorized': return t('model.rejected')
    case 'MODEL_RATE_LIMITED':
    case 'model_quota': return t('model.quota')
    case 'MODEL_UNAVAILABLE':
    case 'model_unavailable': return t('model.unavailable')
    case 'MODEL_TIMEOUT':
    case 'model_timeout': return t('model.timeout')
    case 'MODEL_GUIDE_CONFLICT':
    case 'model_guide_conflict': return t('guide.conflict')
    case 'model_conflict': return t('model.conflict')
    case 'model_invalid': return t('model.invalid')
    default: return t('model.error')
  }
}

export function modelFailure(error: unknown): string {
  return error instanceof ModelError ? error.message : t('model.error')
}

export class ModelError extends Error {
  constructor(readonly code?: string, readonly status?: number) { super(modelError(code)) }
}

async function request(path: string, signal: AbortSignal, post?: { token: string; body: Changes[keyof Changes] }) {
  const response = await apiFetch(`${BASE}/models${path}`, {
    credentials: 'include', cache: 'no-store', redirect: 'error', referrerPolicy: 'origin', signal,
    ...(post && {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': post.token },
      body: JSON.stringify(post.body),
    }),
  })
  const data = await response.json().catch(() => null)
  if (!response.ok || !data) throw new ModelError(data?.code, response.status)
  return data
}

export async function getModels(id: string | null, signal: AbortSignal, view: 'chat' | 'settings' = 'chat'): Promise<ModelSettings> {
  const query = new URLSearchParams()
  if (id) query.set('conversation_id', id)
  query.set('view', view)
  let data: ModelSettings
  try {
    data = await request('?' + query, signal)
  } catch (error) {
    // Older instances reject unknown query fields. Retry this read once,
    // preserving the conversation binding and the original abort signal.
    if (signal.aborted || !(error instanceof ModelError) || error.status !== 400 || error.code !== 'model_invalid') throw error
    query.delete('view')
    data = await request(id ? '?' + query : '', signal)
  }
  if (!data.csrf_token || !data.revision || !Array.isArray(data.catalog) || !Array.isArray(data.choices)
    || typeof data.can_manage !== 'boolean') throw new ModelError()
  return data
}

export async function changeModel<K extends keyof Changes>(action: K, csrf: string, body: Changes[K], signal: AbortSignal) {
  const data = await request('/' + action, signal, { token: csrf, body })
  if (action === 'verify') {
    if (typeof data.proof !== 'string' || !data.proof) throw new ModelError()
    return data.proof
  }
  if (data.ok !== true) throw new ModelError()
  return ''
}

export function modelSelection(settings: ModelSettings | null, id: string | null): ModelSelection | undefined {
  // A paused conversation must never inherit the current default.
  const choice = id ? settings?.selected : settings?.choices.find(item => item.id === settings.default_id)
  if (!settings || settings.publication_pending || choice?.available !== true) return
  return { id: choice.id, revision: settings.revision }
}

export function providerName(provider: string) {
  if (provider.startsWith('compatible-')) return t('model.compatible')
  if (provider === 'mistral') return 'Mistral'
  return provider === 'openai' ? 'OpenAI' : provider === 'deepseek' ? 'DeepSeek' : provider
}
