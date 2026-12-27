import type { OnboardingStatus, OnboardingDiscoveryResult, OnboardingPreviewResult, OnboardingConfirmResult } from './contracts/onboarding'
import { apiFetch, BASE, readErrorDetail, parseJsonResponse } from './http'

export async function getOnboardingStatus(): Promise<OnboardingStatus> {
  const res = await apiFetch(`${BASE}/onboarding/status`, { credentials: 'include' })
  if (!res.ok) throw new Error(await readErrorDetail(res))
  return res.json()
}

export async function discoverWorkspaceRepository(): Promise<OnboardingDiscoveryResult> {
  const res = await apiFetch(`${BASE}/onboarding/discover`, {
    method: 'POST',
    credentials: 'include',
  })
  return parseJsonResponse<OnboardingDiscoveryResult>(res)
}

export async function confirmEntryFile(
  entryPath: string,
  expectedHeadSha?: string | null,
): Promise<OnboardingDiscoveryResult> {
  const res = await apiFetch(`${BASE}/onboarding/entry`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ entry_path: entryPath, expected_head_sha: expectedHeadSha ?? null }),
    credentials: 'include',
  })
  return parseJsonResponse<OnboardingDiscoveryResult>(res)
}

export async function previewOnboardingSetup(input: {
  operation: 'initialize_ledger' | 'install_sidecar'
  entry_path?: string | null
  sidecar_main_path?: string | null
  sidecar_write_dir?: string | null
  ledger_title?: string | null
  operating_currency?: string | null
  expected_head_sha?: string | null
}): Promise<OnboardingPreviewResult> {
  const res = await apiFetch(`${BASE}/onboarding/setup/preview`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
    credentials: 'include',
  })
  return parseJsonResponse<OnboardingPreviewResult>(res)
}

export async function confirmOnboardingSetup(input: {
  operation: 'initialize_ledger' | 'install_sidecar'
  entry_path?: string | null
  sidecar_main_path?: string | null
  sidecar_write_dir?: string | null
  ledger_title?: string | null
  operating_currency?: string | null
  expected_head_sha?: string | null
}): Promise<OnboardingConfirmResult> {
  const res = await apiFetch(`${BASE}/onboarding/setup/confirm`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
    credentials: 'include',
  })
  return parseJsonResponse<OnboardingConfirmResult>(res)
}

export async function cancelOnboardingSetup(): Promise<{ status: string; request_id?: string }> {
  const res = await apiFetch(`${BASE}/onboarding/cancel`, {
    method: 'POST',
    credentials: 'include',
  })
  if (!res.ok) throw new Error(await readErrorDetail(res))
  return res.json()
}
