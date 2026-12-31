import type { OnboardingStatus, OnboardingDiscoveryResult, OnboardingPreviewResult, OnboardingConfirmResult, WelcomeConversation } from './contracts/onboarding'
import { apiFetch, BASE, parseJsonResponse } from './http'

export async function getOnboardingStatus(): Promise<OnboardingStatus> {
  const res = await apiFetch(`${BASE}/onboarding/status`, { credentials: 'include' })
  return parseJsonResponse<OnboardingStatus>(res)
}

async function post<T>(path: string, csrf: string, input: unknown = {}): Promise<T> {
  return parseJsonResponse<T>(await apiFetch(`${BASE}/onboarding/${path}`, {
    method: 'POST', credentials: 'include',
    headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
    body: JSON.stringify(input),
  }))
}

export function discoverWorkspaceRepository(csrf: string, access_id: string) {
  return post<OnboardingDiscoveryResult>('discover', csrf, { access_id })
}

export function confirmEntryFile(csrf: string, access_id: string, entryPath: string, expectedHeadSha?: string | null) {
  return post<OnboardingDiscoveryResult>('entry', csrf, { access_id, entry_path: entryPath, expected_head_sha: expectedHeadSha ?? null })
}

export function previewOnboardingSetup(csrf: string, access_id: string, title: string) {
  return post<OnboardingPreviewResult>('setup/preview', csrf, {
    access_id, operation: 'initialize_ledger', ledger_title: title,
  })
}

export function confirmOnboardingSetup(csrf: string, previewId: string) {
  return post<OnboardingConfirmResult>('setup/confirm', csrf, { preview_id: previewId })
}

export function cancelOnboardingSetup(csrf: string, access_id: string) {
  return post<{ status: string }>('cancel', csrf, { access_id })
}

export function startWalkthrough(csrf: string, recipient: string, access_id: string) {
  return post<{ welcome_conversation: WelcomeConversation | null }>('welcome', csrf, { confirm: true, recipient, access_id })
}
