import type { RegistrationStatus, ActivationVerification, InviteRequest } from './contracts/auth'
import { apiFetch, BASE, parseJsonResponse, publicApiBase } from './http'

export async function getRegistrationStatus(): Promise<RegistrationStatus> {
  const res = await apiFetch(`${BASE}/auth/registration-status`, { credentials: 'include' })
  return parseJsonResponse<RegistrationStatus>(res)
}

export async function requestPasswordReset(email: string, redirectTo: string): Promise<void> {
  const res = await apiFetch(`${BASE}/auth/request-password-reset`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, redirectTo }),
    credentials: 'include',
  })
  await parseJsonResponse<unknown>(res)
}

export async function resetPassword(token: string, newPassword: string): Promise<void> {
  const res = await apiFetch(`${BASE}/auth/reset-password`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token, newPassword }),
    credentials: 'include',
  })
  await parseJsonResponse<unknown>(res)
}

export async function verifyActivationToken(token: string): Promise<ActivationVerification> {
  const res = await apiFetch(`${publicApiBase()}/activation/verify?token=${encodeURIComponent(token)}`)
  return parseJsonResponse<ActivationVerification>(res)
}

export async function activateRegister(token: string, name: string, password: string, locale?: string): Promise<void> {
  const res = await apiFetch(`${publicApiBase()}/activation/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token, name, password, locale }),
    credentials: 'include',
  })
  await parseJsonResponse<unknown>(res)
}

export async function submitInviteRequest(body: InviteRequest): Promise<{ message: string }> {
  const res = await apiFetch(`${publicApiBase()}/invite-requests`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  return parseJsonResponse<{ message: string }>(res)
}

export async function updateUserLocale(locale: string): Promise<void> {
  const res = await apiFetch(`${BASE}/user/locale`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ locale }),
    credentials: 'include',
  })
  await parseJsonResponse<unknown>(res)
}
