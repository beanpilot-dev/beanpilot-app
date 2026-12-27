import { afterEach, describe, expect, it, vi } from 'vitest'
import { activateRegister, requestPasswordReset, resetPassword, submitInviteRequest, verifyActivationToken } from '../src/api/auth'
import { ApiResponseError } from '../src/api/http'

afterEach(() => vi.unstubAllGlobals())

describe('account API contracts', () => {
  it('uses the public auth prefix for password recovery', async () => {
    const fetch = vi.fn().mockImplementation(async () => new Response(JSON.stringify({ status: true })))
    vi.stubGlobal('fetch', fetch)
    await requestPasswordReset('fixture@example.test', 'http://localhost:5173/reset-password')
    await resetPassword('synthetic-token', 'synthetic-password')
    expect(fetch.mock.calls.map(([url]) => url)).toEqual(['/api/auth/request-password-reset', '/api/auth/reset-password'])
    expect(fetch.mock.calls.every(([, options]) => options.credentials === 'include')).toBe(true)
  })

  it('preserves structured post-commit recovery errors and request correlation', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({
      detail: 'Account created, but automatic sign-in failed.', code: 'auto_login_failed', request_id: 'fixture-reference',
    }), { status: 503 })))
    await expect(activateRegister('synthetic-token', 'Fixture', 'synthetic-password')).rejects.toMatchObject({
      status: 503, data: { code: 'auto_login_failed', request_id: 'fixture-reference' },
    })
  })

  it('distinguishes existing accounts from duplicate invitations', async () => {
    for (const code of ['email_taken', 'duplicate_email']) {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ detail: 'Conflict', code }), { status: 409 })))
      await expect(submitInviteRequest({ email: 'fixture@example.test', getting_started: 'new_to_beancount', agreed_terms: true, beta_updates: false }))
        .rejects.toMatchObject({ status: 409, data: { code } })
    }
  })

  it('does not turn verification transport failures into invalid-token results', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ detail: 'Unavailable' }), { status: 503 })))
    await expect(verifyActivationToken('synthetic-token')).rejects.toBeInstanceOf(ApiResponseError)
  })
})
