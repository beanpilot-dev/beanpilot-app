import { t } from '../i18n'
import { ApiResponseError, apiFetch, BASE, parseJsonResponse } from './http'

export interface LedgerStatus {
  access_id: string
  kind: 'github' | 'local' | 'ssh'
  repository?: string
  entry_path: string
  branch: string
  head_sha: string
  checked_at: string | null
  validation: 'CLEAN' | 'BALANCE_ERRORS' | 'UNCHECKED'
  management_enabled: boolean
  guide_binding?: string | null
  sidecar_write_dir: string | null
  installation_access?: 'read' | 'write'
  write_access: 'read' | 'write' | 'unknown'
  csrf_token: string
}

// Older servers may omit the fingerprint. They must perform an uncached read.
export function canReadGuide(ledger: LedgerStatus) {
  return ledger.management_enabled && (ledger.validation === 'CLEAN' || ledger.validation === 'BALANCE_ERRORS')
    && ledger.guide_binding !== null
}

export interface WritePreview {
  repository?: string
  preview_id: string
  kind: 'adopt' | 'install'
  entry_path: string
  sidecar_main_path: string
  sidecar_write_dir: string
  head_sha: string
  branch: string
  include_line: string
  file_header?: string
  existing_files: string[]
}

export function ledgerError(error: unknown, publishing = false) {
  const data = error instanceof ApiResponseError ? error.data : null
  switch (data?.code ?? data?.error?.code) {
    case 'WRITE_DISABLED': return t('access.denied')
    case 'PUSH_REJECTED': return t('access.rejected')
    case 'LAYOUT_CONFLICT': return t('access.conflict')
    case 'PUBLICATION_UNCONFIRMED': return t('access.unconfirmed')
    case 'STALE_REPOSITORY': case 'PREVIEW_REQUIRED': case 'CONCURRENT_REVISION':
    case 'BINDING_MISMATCH': case 'PUBLICATION_CONFLICT': return t('access.stale')
    case 'INVALID_BEANCOUNT_ENTRY': case 'LEDGER_INVALID': case 'UNSAFE_LEDGER':
    case 'ENTRY_FILE_NOT_FOUND': case 'INVALID_ENTRY_PATH': case 'PATH_TRAVERSAL':
    case 'PLUGIN_REJECTED': case 'BEANCOUNT_CHECK_FAILED': return t('access.invalid')
    default: return publishing ? t('access.unconfirmed') : t('access.unavailable')
  }
}

const url = `${BASE}/workspace/ledger/access`
export async function getAccess(signal?: AbortSignal) {
  return parseJsonResponse<LedgerStatus>(await apiFetch(url, { credentials: 'include', signal }))
}

async function change<T>(csrf: string, action: string, identity?: { preview_id: string } | { access_id: string }) {
  return parseJsonResponse<T>(await apiFetch(url, {
    method: 'POST', credentials: 'include', body: JSON.stringify({ action, ...identity }),
    headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
  }))
}

export const checkAccess = (csrf: string) => change<LedgerStatus>(csrf, 'check')
export const previewAccess = (csrf: string, access_id: string) => change<WritePreview>(csrf, 'preview', { access_id })
export const confirmAccess = (csrf: string, previewId: string) =>
  change<{ status: 'success'; head_sha: string }>(csrf, 'confirm', { preview_id: previewId })
export const disableAccess = (csrf: string, access_id: string) => change<{ status: 'disabled' }>(csrf, 'disable', { access_id })
