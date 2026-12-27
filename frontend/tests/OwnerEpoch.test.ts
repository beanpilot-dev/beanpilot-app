import { afterEach, expect, it, vi } from 'vitest'

afterEach(() => {
  vi.resetModules()
  vi.unstubAllGlobals()
})

it('keeps the first owner session and binding pinned across requests and blocks a stale tab', async () => {
  const reload = vi.fn()
  const documentElement = { inert: false }
  vi.stubGlobal('document', { documentElement })
  vi.stubGlobal('window', { location: { reload } })
  const header = 'x-beanpilot-owner-epoch'
  const response = (tag: string, status = 200) => Response.json({}, { headers: { [header]: tag }, status })
  const fetch = vi.fn().mockResolvedValueOnce(response('first'))
    .mockResolvedValueOnce(response('first', 401)) // rejected model credential
    .mockResolvedValueOnce(response('second', 409))
  vi.stubGlobal('fetch', fetch)
  const { setOwnerRuntime } = await import('../src/runtime')
  const { apiFetch, ownerBindingKey } = await import('../src/api/http')
  setOwnerRuntime(true)
  await apiFetch('/api/app/capabilities')
  expect(ownerBindingKey()).toBe('first')
  await apiFetch('/api/models/verify', { method: 'POST', headers: { 'X-CSRF-Token': 'test' } })
  expect(fetch.mock.calls[1][1].headers.get(header)).toBe('first')
  expect(fetch.mock.calls[1][1].headers.get('x-csrf-token')).toBe('test')
  expect(reload).not.toHaveBeenCalled()
  await expect(apiFetch('/api/conversations')).rejects.toThrow('Owner session changed')
  expect(documentElement.inert).toBe(true)
  expect(reload).toHaveBeenCalledOnce()
  expect(ownerBindingKey()).toBe('first')
  await expect(apiFetch('/api/chat', { method: 'POST' })).rejects.toThrow('Owner session changed')
  expect(fetch).toHaveBeenCalledTimes(3)
})
