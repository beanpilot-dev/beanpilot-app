import type { AdminAvailability, AdminUserSummary, AdminUsageTotals, AdminUsageEvent, AdminDailyUsage, AdminRunSummary, AdminHealth } from './contracts/admin'
import { apiFetch, BASE, parseJsonResponse } from './http'

export async function getAdminAvailability(): Promise<AdminAvailability> {
  const res = await apiFetch(`${BASE}/admin/availability`, { credentials: 'include' })
  return parseJsonResponse<AdminAvailability>(res)
}

export async function getAdminUsers(): Promise<{ users: AdminUserSummary[] }> {
  const res = await apiFetch(`${BASE}/admin/users`, { credentials: 'include' })
  return parseJsonResponse<{ users: AdminUserSummary[] }>(res)
}

export async function getAdminUsage(): Promise<{
  totals_by_user: AdminUsageTotals[]
  recent_events: AdminUsageEvent[]
  daily: AdminDailyUsage[]
}> {
  const res = await apiFetch(`${BASE}/admin/usage`, { credentials: 'include' })
  return parseJsonResponse<{
    totals_by_user: AdminUsageTotals[]
    recent_events: AdminUsageEvent[]
    daily: AdminDailyUsage[]
  }>(res)
}

export async function getAdminRuns(): Promise<{ runs: AdminRunSummary[] }> {
  const res = await apiFetch(`${BASE}/admin/runs`, { credentials: 'include' })
  return parseJsonResponse<{ runs: AdminRunSummary[] }>(res)
}

export async function getAdminFailures(): Promise<{ failures: AdminRunSummary[] }> {
  const res = await apiFetch(`${BASE}/admin/failures`, { credentials: 'include' })
  return parseJsonResponse<{ failures: AdminRunSummary[] }>(res)
}

export async function getAdminHealth(): Promise<AdminHealth> {
  const res = await apiFetch(`${BASE}/admin/health`, { credentials: 'include' })
  return parseJsonResponse<AdminHealth>(res)
}
